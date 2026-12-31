/**
 * Judge HTTP API (node:http, zero deps).
 * Auth: POST /api/sessions returns a one-time sessionToken; bot-bids and
 * settle require header x-session-token. A judgeAddress in a body is NOT
 * proof of ownership, so it is never trusted alone. Bot bid values are
 * never returned (but defaults are public in this repo: demo scenario,
 * not secret from repo readers). Binds HOST (default 127.0.0.1); public
 * hosting needs a reverse proxy/tunnel in front.
 * v2: session responses carry round/bond durations and on-chain
 * deadlines (null on a v1 ABI); settle works post-deadline too, where
 * the contract auto-fills non-submitters in the settle tx. Auth is
 * unchanged: settle/bot-bids still require the session token.
 * Health: bot balances cached (30s fresh, stale-while-revalidate
 * to 5min flagged balancesStale, retry + RPC endpoint rotation);
 * a flaky seed node must not 503 Live-mode entry for funded bots.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Contract, getAddress, isAddress } from "ethers";
import { BotTxQueue } from "./botQueue.js";
import { ZamaFheSdkAdapter } from "./fheAdapter.js";
import { loadBotKeystores } from "./keystore.js";
import { SessionRateLimiter } from "./rateLimit.js";
import { AjoBotRunner, BSC_TESTNET_CHAIN_ID, ajoCapabilities, durationsFromEnv, factoryAddressFromEnv, ethersConnector, loadArtifacts, readMissingMembers, type JudgeSession } from "./runner.js";
import { createBalanceReader, createBscProvider, pickRpcUrl, resolveRpcUrls } from "./rpc.js";
import { consoleTimingSink } from "./timing.js";

export interface ServerDeps {
  runner: Pick<AjoBotRunner,"botAddresses"|"createJudgeSession"|"botSubmitRoundFromDeposit"|"settleRound">;
  balanceReader: { getBalance(a:string): Promise<bigint> };
  /** On-chain currentRound reader; bot-bids round must match it. */
  roundReader?: (ajoAddress:string)=>Promise<number>;
  /** On-chain roundSettled(round) reader (public bool). With it, a
   * /settle that names a round is idempotent: an already-settled
   * round returns alreadySettled and sends no tx. */
  roundSettledReader?: (ajoAddress:string,round:number)=>Promise<boolean>;
  tokenAddress: string; corsOrigin?: string; trustProxy?: boolean;
  minBotGasWei?: bigint; limiter?: SessionRateLimiter;
  /** Bot balance cache: fresh TTL, max stale served on RPC error,
   * per-attempt timeout and attempts per refresh. Defaults
   * 30s / 5min / 4s / 3. Set cache+stale to 0 to fail closed on
   * every request (tests). */
  balanceCacheMs?: number; balanceStaleMs?: number;
  balanceTimeoutMs?: number; balanceAttempts?: number;
  defaultBotBids?: readonly [bigint,bigint,bigint];
  /** v2 durations the runner creates sessions with (health display). */
  sessionDurations?: { roundDuration: bigint; bondDuration: bigint };
  /** Refresh on-chain deadlines after settle (nulls on v1 ABI). */
  deadlineReader?: (ajoAddress:string)=>Promise<{bondDeadline?:bigint;roundDeadline?:bigint}>;
  /** Deposit prewarm slot readiness for /api/health (public: bot
   * addresses and booleans only, never handles or proofs). */
  prewarmStatus?: ()=>{bot:string;minted:boolean;encryptedReady:boolean}[];
}
interface Stored { ajoAddress:string; judgeAddress:string; token:string;
  roundsSubmitted:Set<number>; inFlight:Set<string>; createdAt:number;
  settleJob?:{jobId:string;round:number|null};
  botAddresses:[string,string,string]; contributionTarget:string; bondTarget:string; depositPerBot:string;
  roundDuration:string|null; bondDuration:string|null; bondDeadline:string|null; roundDeadline:string|null; }
const MAX_BODY=4096;
function send(res:ServerResponse,status:number,body:unknown,cors:string){
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Access-Control-Allow-Origin":cors,
    "Access-Control-Allow-Methods":"GET, POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type, x-session-token","Cache-Control":"no-store"});
  res.end(JSON.stringify(body));
}
async function readJson(req:IncomingMessage):Promise<Record<string,unknown>>{
  const chunks:Buffer[]=[];let total=0;
  for await(const c of req){const b=Buffer.isBuffer(c)?c:Buffer.from(c);total+=b.length;
    if(total>MAX_BODY)throw new Error("Request body too large");chunks.push(b);}
  if(!total)return{};
  const p:unknown=JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if(!p||typeof p!=="object"||Array.isArray(p))throw new Error("Expected JSON object");
  return p as Record<string,unknown>;
}
function clientIp(req:IncomingMessage,trust:boolean):string{
  if(trust){const x=req.headers["x-forwarded-for"];const f=Array.isArray(x)?x[0]:x?.split(",")[0];
    if(f?.trim())return f.trim();}
  return req.socket.remoteAddress??"unknown";
}
function tokenOk(req:IncomingMessage,stored:Stored):boolean{
  const h=req.headers["x-session-token"]; if(typeof h!=="string")return false;
  const a=Buffer.from(h),b=Buffer.from(stored.token);
  return a.length===b.length&&timingSafeEqual(a,b);
}
export function createJudgeApiServer(deps:ServerDeps):Server&{warmBalances():Promise<void>}{
  const cors=deps.corsOrigin??"*", trust=deps.trustProxy??false;
  const minGas=deps.minBotGasWei??15_000_000_000_000_000n;
  const bids=deps.defaultBotBids??([10n,0n,30n] as const);
  const limiter=deps.limiter??new SessionRateLimiter({windowMs:3600_000,maxPerIp:20,maxPerWallet:10,maxGlobal:20});
  const botSet=new Set(deps.runner.botAddresses.map(a=>a.toLowerCase()));
  const sessions=new Map<string,Stored>();
  const inFlightByWallet=new Map<string,{jobId:string;token:string}>();
  // Cloudflare proxy times out ~100s (524) while FHE create/bids/settle
  // can take longer. Long POSTs return 202 + jobId; client polls GET.
  interface Job{token:string;status:"running"|"done"|"failed";result?:unknown;error?:string;createdAt:number}
  const jobs=new Map<string,Job>();
  function startJob(token:string,work:()=>Promise<unknown>):string{
    const jobId=randomBytes(16).toString("hex");
    const job:Job={token,status:"running",createdAt:Date.now()};jobs.set(jobId,job);
    void work().then(result=>{job.status="done";job.result=result;})
      .catch(e=>{job.status="failed";job.error=e instanceof Error?e.message:String(e);});
    return jobId;
  }
  // Bot balances are cached per bot: a health check must not do 3
  // fresh RPC reads every time. 18 Dec 2026 the boot-picked seed
  // node went slow, every getBalance timed out, and /api/health
  // 503'd in a loop so Live mode would not open for funded bots.
  // Fresh 30s; past that, serve stale instantly and refresh in the
  // background (single-flight); stale is only served up to 5min and
  // is flagged in the health body, never presented as fresh. A
  // refresh retries each bot (the balance reader rotates RPC
  // endpoints per failure) with a short per-attempt timeout. Cold
  // or too-old cache awaits the refresh and fails closed on error.
  const cacheMs=deps.balanceCacheMs??30_000, staleMs=deps.balanceStaleMs??300_000;
  const attemptMs=deps.balanceTimeoutMs??4_000, attempts=Math.max(1,deps.balanceAttempts??3);
  const balCache=new Map<string,{balanceWei:bigint;at:number}>();
  let balInFlight:Promise<void>|null=null, balError:string|null=null;
  async function readBot(address:string):Promise<bigint>{
    let last:unknown;
    for(let i=1;i<=attempts;i++){
      try{
        return await Promise.race([deps.balanceReader.getBalance(address),
          new Promise<never>((_,rej)=>setTimeout(()=>rej(new Error(`getBalance timeout after ${attemptMs}ms`)),attemptMs))]);
      }catch(e){last=e; if(i<attempts)await new Promise(r=>setTimeout(r,400*i));}
    }
    throw last instanceof Error?last:new Error(String(last));
  }
  function refreshBalances():Promise<void>{
    if(balInFlight)return balInFlight;
    balInFlight=(async()=>{
      const results=await Promise.allSettled(deps.runner.botAddresses.map(async address=>{
        const balanceWei=await readBot(address);
        balCache.set(address,{balanceWei,at:Date.now()});
      }));
      const failed=results.filter((r):r is PromiseRejectedResult=>r.status==="rejected");
      balError=failed.length?failed.map(r=>r.reason instanceof Error?r.reason.message:String(r.reason)).join("; "):null;
      if(failed.length)throw new Error(balError??"balance refresh failed");
    })().finally(()=>{balInFlight=null;});
    return balInFlight;
  }
  async function gas(){
    const now=Date.now();
    const ages=deps.runner.botAddresses.map(a=>{const c=balCache.get(a);return c?now-c.at:Infinity;});
    const maxAge=Math.max(...ages);
    if(maxAge>cacheMs){
      if(maxAge<=staleMs){
        void refreshBalances().catch(()=>{}); // stale-while-revalidate
      }else{
        try{await refreshBalances();}
        catch(e){ if(maxAge>staleMs)throw e; } // too old: fail closed
      }
    }
    const rows=deps.runner.botAddresses.map(address=>({address,balanceWei:balCache.get(address)!.balanceWei}));
    const low=rows.filter(r=>r.balanceWei<minGas);
    if(low.length)throw new Error(`Bot tBNB below floor: ${low.map(r=>`${r.address}=${r.balanceWei}`).join(", ")}`);
    const ageMs=Math.max(...deps.runner.botAddresses.map(a=>Date.now()-balCache.get(a)!.at));
    return{bots:rows.map(r=>({address:r.address,balanceWei:r.balanceWei.toString()})),
      balancesStale:ageMs>cacheMs,balanceAgeMs:ageMs,
      ...(ageMs>cacheMs&&balError?{balanceError:balError}:{})};
  }
  const pub=(s:Stored)=>({ajoAddress:s.ajoAddress,judgeAddress:s.judgeAddress,botAddresses:s.botAddresses,
    contributionTarget:s.contributionTarget,bondTarget:s.bondTarget,depositPerBot:s.depositPerBot,tokenAddress:deps.tokenAddress,
    roundDuration:s.roundDuration,bondDuration:s.bondDuration,bondDeadline:s.bondDeadline,roundDeadline:s.roundDeadline});
  const server=createServer(async(req,res)=>{
    const method=req.method??"GET";
    const pathname=new URL(req.url??"/","http://127.0.0.1").pathname;
    if(method==="OPTIONS"){res.writeHead(204,{"Access-Control-Allow-Origin":cors,"Access-Control-Allow-Methods":"GET, POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type, x-session-token"});res.end();return;}
    try{
      if(method==="GET"&&pathname==="/api/health"){
        try{const g=await gas();send(res,200,{ok:true,chainId:97,tokenAddress:deps.tokenAddress,bots:g.bots,
          balancesStale:g.balancesStale,balanceAgeMs:g.balanceAgeMs,...("balanceError" in g?{balanceError:g.balanceError}:{}),activeSessions:sessions.size,
          roundDuration:deps.sessionDurations?deps.sessionDurations.roundDuration.toString():null,
          bondDuration:deps.sessionDurations?deps.sessionDurations.bondDuration.toString():null,
          ...(deps.prewarmStatus?{prewarm:deps.prewarmStatus().map(p=>({bot:p.bot,minted:p.minted,encryptedReady:p.encryptedReady}))}:{})},cors);}
        catch(e){send(res,503,{ok:false,error:e instanceof Error?e.message:String(e)},cors);} return;
      }
      const jm=/^\/api\/jobs\/([0-9a-f]{32})$/.exec(pathname);
      if(method==="GET"&&jm){
        const job=jobs.get(jm[1]);
        if(!job){send(res,404,{error:"Unknown job"},cors);return;}
        const h=req.headers["x-session-token"];
        if(typeof h!=="string"||h.length!==job.token.length||!timingSafeEqual(Buffer.from(h),Buffer.from(job.token))){
          send(res,403,{error:"Missing or wrong x-session-token"},cors);return;}
        if(job.status==="running"){send(res,202,{status:"running"},cors);return;}
        if(job.status==="failed"){send(res,500,{status:"failed",error:job.error},cors);return;}
        send(res,200,{status:"done",result:job.result},cors);return;
      }
      if(method==="POST"&&pathname==="/api/sessions"){
        const body=await readJson(req); const raw=body.judgeAddress;
        if(typeof raw!=="string"||!isAddress(raw)){send(res,400,{error:"Invalid or missing judgeAddress"},cors);return;}
        const judgeAddress=getAddress(raw), walletKey=judgeAddress.toLowerCase();
        if(botSet.has(walletKey)){send(res,400,{error:"judgeAddress cannot match a bot address"},cors);return;}
        const active=inFlightByWallet.get(walletKey);
        if(active){send(res,202,{status:"running",jobId:active.jobId,sessionToken:active.token,deduplicated:true},cors);return;}
        const ip=clientIp(req,trust), verdict=limiter.check(ip,walletKey);
        if(!verdict.allowed){res.setHeader("Retry-After",String(verdict.retryAfterSec));
          send(res,429,{error:`Rate limit exceeded (${verdict.scope})`,scope:verdict.scope,retryAfterSec:verdict.retryAfterSec},cors);return;}
        try{await gas();}catch(e){send(res,503,{error:e instanceof Error?e.message:"Bots low on tBNB"},cors);return;}
        limiter.record(ip,walletKey);
        const token=randomBytes(32).toString("hex");
        const jobId=startJob(token,async()=>{
          try{
            // prepareBids: bot bids encrypt while the judge bonds (Step 2).
            const s=await deps.runner.createJudgeSession({judgeAddress,prepareBids:bids});
            const stored:Stored={ajoAddress:s.ajoAddress,judgeAddress:s.judgeAddress,botAddresses:s.botAddresses,
              contributionTarget:s.contributionTarget.toString(),bondTarget:s.bondTarget.toString(),
              depositPerBot:s.depositPerBot.toString(),token,
              roundDuration:s.roundDuration?.toString()??null,bondDuration:s.bondDuration?.toString()??null,
              bondDeadline:s.bondDeadline?.toString()??null,roundDeadline:s.roundDeadline?.toString()??null,
              roundsSubmitted:new Set(),inFlight:new Set(),createdAt:Date.now()};
            sessions.set(s.ajoAddress.toLowerCase(),stored);
            return{...pub(stored),sessionToken:token};
          }finally{inFlightByWallet.delete(walletKey);}
        });
        inFlightByWallet.set(walletKey,{jobId,token});
        send(res,202,{status:"running",jobId,sessionToken:token},cors);
        return;
      }
      const m=/^\/api\/sessions\/(0x[a-fA-F0-9]{40})\/(bot-bids|settle)$/.exec(pathname);
      if(method==="POST"&&m){
        const stored=sessions.get(m[1].toLowerCase());
        if(!stored){send(res,404,{error:"Unknown judge session"},cors);return;}
        if(!tokenOk(req,stored)){send(res,403,{error:"Missing or wrong x-session-token"},cors);return;}
        if(m[2]==="settle"){
          // settleRound() settles whatever round is CURRENT, then
          // advances it. A repeated /settle (double click, reload,
          // client timeout on a mined tx) must never settle the next
          // round. The client names the round it means; the chain's
          // public roundSettled(round) decides. No round = legacy.
          const body=await readJson(req);
          const hasRound=body.round!==undefined;
          const round=hasRound?body.round:null;
          if(hasRound&&(typeof round!=="number"||!Number.isInteger(round)||round<0||round>3)){
            send(res,400,{error:"round must be an integer 0..3"},cors);return;}
          const r=round as number|null;
          const done=(extra:Record<string,unknown>)=>({ajoAddress:stored.ajoAddress,round:r,roundSettled:true,
            bondDeadline:stored.bondDeadline,roundDeadline:stored.roundDeadline,...extra});
          const isSettled=async()=>r!==null&&deps.roundSettledReader?await deps.roundSettledReader(stored.ajoAddress,r):false;
          // Fast path: already settled on chain, answer now, no job, no
          // tx. A read error falls through; the job re-checks.
          if(!stored.inFlight.has("settle")){
            let settledNow=false; try{settledNow=await isSettled();}catch{/* job re-checks */}
            if(settledNow){send(res,200,done({alreadySettled:true,settleTxHash:null}),cors);return;}
            if(r!==null&&deps.roundReader){
              let onChain:number|null=null; try{onChain=await deps.roundReader(stored.ajoAddress);}catch{/* job re-checks */}
              if(onChain!==null&&onChain!==r){send(res,409,{error:`round mismatch: on-chain currentRound=${onChain}`},cors);return;}
            }
          }
          // Concurrent call: same round shares the running job. Check
          // and set below have no await between them.
          if(stored.inFlight.has("settle")){
            const j=stored.settleJob;
            if(j&&j.round===r){send(res,202,{status:"running",jobId:j.jobId,deduplicated:true},cors);return;}
            send(res,409,{error:"settle already in flight for another round"},cors);return;
          }
          // Lock with no await between check and set, so concurrent
          // calls cannot both pass; chain checks run inside the job.
          stored.inFlight.add("settle");
          const jobId=startJob(stored.token,async()=>{try{
            if(await isSettled())return done({alreadySettled:true,settleTxHash:null});
            if(r!==null&&deps.roundReader){
              const onChain=await deps.roundReader(stored.ajoAddress);
              if(onChain!==r)throw new Error(`round mismatch: on-chain currentRound=${onChain}, settle asked for round ${r}`);
            }
            // Post-deadline settle auto-fills on-chain; refresh the
            // next round's deadline for the UI. A read failure does not
            // un-settle the round: report nulls, keep roundSettled true.
            const refresh=async()=>{if(deps.deadlineReader){try{const d=await deps.deadlineReader(stored.ajoAddress);
              stored.bondDeadline=d.bondDeadline?.toString()??stored.bondDeadline;
              stored.roundDeadline=d.roundDeadline?.toString()??stored.roundDeadline;}catch{/* keep prior */}}};
            let settled:unknown;
            try{settled=await deps.runner.settleRound(stored.ajoAddress);}
            catch(e){
              // Tx may have landed even though the send/wait failed
              // (RPC timeout). Chain truth wins; never resend.
              let landed=false; try{landed=await isSettled();}catch{/* report original error */}
              if(!landed)throw e;
              await refresh();
              return done({alreadySettled:false,recovered:true,settleTxHash:null});
            }
            await refresh();
            return done({alreadySettled:false,settleTxHash:(settled as {txHash?:string}|undefined)?.txHash??null});}
          finally{stored.inFlight.delete("settle");stored.settleJob=undefined;}});
          stored.settleJob={jobId,round:r};
          send(res,202,{status:"running",jobId},cors);return;
        }
        const body=await readJson(req);
        const round=typeof body.round==="number"?body.round:0;
        if(!Number.isInteger(round)||round<0||round>3){send(res,400,{error:"round must be an integer 0..3"},cors);return;}
        if(deps.roundReader){
          const onChain=await deps.roundReader(stored.ajoAddress);
          if(onChain!==round){send(res,409,{error:`round mismatch: on-chain currentRound=${onChain}`},cors);return;}
        }
        if(stored.roundsSubmitted.has(round)){send(res,200,{ajoAddress:stored.ajoAddress,round,botsSubmitted:3,alreadySubmitted:true},cors);return;}
        const key=`bids-${round}`;
        if(stored.inFlight.has(key)){send(res,409,{error:"bot bids already in flight for this round"},cors);return;}
        stored.inFlight.add(key); // lock BEFORE work: concurrent calls cannot both pass
        const jobId=startJob(stored.token,async()=>{
          try{await deps.runner.botSubmitRoundFromDeposit(stored.ajoAddress,bids);
            stored.roundsSubmitted.add(round);
            return{ajoAddress:stored.ajoAddress,round,botsSubmitted:3};}
          finally{stored.inFlight.delete(key);}});
        send(res,202,{status:"running",jobId},cors);return;
      }
      send(res,404,{error:"Not found"},cors);
    }catch(e){const msg=e instanceof Error?e.message:String(e);
      send(res,msg.includes("JSON")||msg.includes("too large")?400:502,{error:msg},cors);}
  });
  // Boot warm-up hook: fill the balance cache before listening so
  // the first judge health check is instant, not a cold RPC read.
  return Object.assign(server,{warmBalances:async()=>{await gas();}});
}
async function startServer():Promise<void>{
  const rpcUrl=await pickRpcUrl(resolveRpcUrls(),{log:console.log});
  const tokenAddress=process.env.AJO_TOKEN_ADDRESS??"0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B";
  const port=Number(process.env.PORT??8787), host=process.env.HOST??"127.0.0.1";
  const artifacts=await loadArtifacts();
  const provider=createBscProvider(rpcUrl);
  if((await provider.getNetwork()).chainId!==BSC_TESTNET_CHAIN_ID)throw new Error("Expected BSC testnet (97)");
  const loaded=await loadBotKeystores(provider,["bot1","bot2","bot3"],{
    keystoreDir:process.env.BOT_KEYSTORE_DIR||undefined,
    sharedPassword:process.env.BOT_SHARED_PASSWORD==="1"});
  const fhe=new ZamaFheSdkAdapter({chainId:97,rpcUrl}); await fhe.init();
  // Warm KMS keys at boot: first encrypt pays lazy key fetch/verify
  // (~52s on Alex's PC 17 Dec). Never let a judge request absorb it.
  if(process.env.SKIP_FHE_WARMUP!=="1"){
    console.log("[warmup] first encrypt verifying Zama KMS keys, ~30-90s...");
    const warmMs=await fhe.warmup({contractAddress:tokenAddress,userAddress:loaded[0].address});
    console.log(`[warmup] done in ${warmMs} ms; judge sessions now fast`);
  }
  const durations=durationsFromEnv();
  const caps=ajoCapabilities(artifacts.ajoAbi);
  const deadlineReader=async(a:string)=>{
    if(!caps.hasDeadlines)return{};
    const c=new Contract(a,artifacts.ajoAbi,provider);
    return{bondDeadline:(await c.bondDeadline()) as bigint,roundDeadline:(await c.roundDeadline()) as bigint};
  };
  const runner=new AjoBotRunner({bots:[BotTxQueue.fromLoadedBot(loaded[0]),BotTxQueue.fromLoadedBot(loaded[1]),BotTxQueue.fromLoadedBot(loaded[2])],
    tokenAddress,fhe,connector:ethersConnector(artifacts),ajoAbi:artifacts.ajoAbi,...durations,deadlineReader,
    missingMembersReader:async(a:string)=>caps.hasAutoFill?readMissingMembers(new Contract(a,artifacts.ajoAbi,provider) as never):{missing:[]},
    factoryAddress:factoryAddressFromEnv(),factoryAbi:artifacts.factoryAbi,
    // Per-stage seconds for judge wait analysis ([timing] lines).
    timingSink:consoleTimingSink});
  // Balance reads rotate across all candidate endpoints on failure
  // (reads only); tx sending stays on the boot-picked provider.
  const balanceReader=createBalanceReader([rpcUrl,...resolveRpcUrls().filter(u=>u!==rpcUrl)]);
  const server=createJudgeApiServer({runner,balanceReader,tokenAddress,
    roundReader:async(a)=>Number(await new Contract(a,artifacts.ajoAbi,provider).currentRound()),
    roundSettledReader:async(a,round)=>Boolean(await new Contract(a,artifacts.ajoAbi,provider).roundSettled(BigInt(round))),
    sessionDurations:durations,deadlineReader,
    prewarmStatus:()=>runner.depositPrewarmer?.status()??[],
    corsOrigin:process.env.CORS_ORIGIN??"*",trustProxy:process.env.TRUST_PROXY==="true"});
  // Pre-mint + pre-encrypt each bot's default deposit in the
  // background so Step 1 skips the faucet tx and the encrypt wait.
  // PREWARM=0 disables it (every session then runs the full flow).
  if(process.env.PREWARM!=="0"){runner.startDepositPrewarm();console.log("[prewarm] deposit prewarm started (1 slot per bot)");}
  console.log(`[v2] durations round=${durations.roundDuration}s bond=${durations.bondDuration}s verifyPotFull=${caps.hasVerifyPotFull} deadlines=${caps.hasDeadlines}`);
  // Fill the balance cache before listening; a slow RPC here must
  // not block boot forever, health retries on its own after.
  try{await Promise.race([server.warmBalances(),
    new Promise((_,rej)=>setTimeout(()=>rej(new Error("balance warm-up timeout")),20_000))]);
    console.log("[health] bot balances cached");}
  catch(e){console.log(`[health] balance warm-up failed (${e instanceof Error?e.message:e}); health will retry`);}
  server.listen(port,host,()=>console.log(`[AjoShield Bot API] http://${host}:${port} chain=97 token=${tokenAddress}`));
}
if(process.argv[1]===fileURLToPath(import.meta.url))
  startServer().catch(e=>{console.error(e instanceof Error?e.message:e);process.exit(1);});
