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
import { createBscProvider, pickRpcUrl, resolveRpcUrls } from "./rpc.js";

export interface ServerDeps {
  runner: Pick<AjoBotRunner,"botAddresses"|"createJudgeSession"|"botSubmitRoundFromDeposit"|"settleRound">;
  balanceReader: { getBalance(a:string): Promise<bigint> };
  /** On-chain currentRound reader; bot-bids round must match it. */
  roundReader?: (ajoAddress:string)=>Promise<number>;
  tokenAddress: string; corsOrigin?: string; trustProxy?: boolean;
  minBotGasWei?: bigint; limiter?: SessionRateLimiter;
  defaultBotBids?: readonly [bigint,bigint,bigint];
  /** v2 durations the runner creates sessions with (health display). */
  sessionDurations?: { roundDuration: bigint; bondDuration: bigint };
  /** Refresh on-chain deadlines after settle (nulls on v1 ABI). */
  deadlineReader?: (ajoAddress:string)=>Promise<{bondDeadline?:bigint;roundDeadline?:bigint}>;
}
interface Stored { ajoAddress:string; judgeAddress:string; token:string;
  roundsSubmitted:Set<number>; inFlight:Set<string>; createdAt:number;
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
export function createJudgeApiServer(deps:ServerDeps):Server{
  const cors=deps.corsOrigin??"*", trust=deps.trustProxy??false;
  const minGas=deps.minBotGasWei??15_000_000_000_000_000n;
  const bids=deps.defaultBotBids??([10n,0n,30n] as const);
  const limiter=deps.limiter??new SessionRateLimiter({windowMs:3600_000,maxPerIp:5,maxPerWallet:2,maxGlobal:20});
  const botSet=new Set(deps.runner.botAddresses.map(a=>a.toLowerCase()));
  const sessions=new Map<string,Stored>();
  const inFlightByWallet=new Map<string,Promise<JudgeSession>>();
  async function gas(){
    const rows=await Promise.all(deps.runner.botAddresses.map(async address=>({address,balanceWei:await deps.balanceReader.getBalance(address)})));
    const low=rows.filter(r=>r.balanceWei<minGas);
    if(low.length)throw new Error(`Bot tBNB below floor: ${low.map(r=>`${r.address}=${r.balanceWei}`).join(", ")}`);
    return rows.map(r=>({address:r.address,balanceWei:r.balanceWei.toString()}));
  }
  const pub=(s:Stored)=>({ajoAddress:s.ajoAddress,judgeAddress:s.judgeAddress,botAddresses:s.botAddresses,
    contributionTarget:s.contributionTarget,bondTarget:s.bondTarget,depositPerBot:s.depositPerBot,tokenAddress:deps.tokenAddress,
    roundDuration:s.roundDuration,bondDuration:s.bondDuration,bondDeadline:s.bondDeadline,roundDeadline:s.roundDeadline});
  return createServer(async(req,res)=>{
    const method=req.method??"GET";
    const pathname=new URL(req.url??"/","http://127.0.0.1").pathname;
    if(method==="OPTIONS"){res.writeHead(204,{"Access-Control-Allow-Origin":cors,"Access-Control-Allow-Methods":"GET, POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type, x-session-token"});res.end();return;}
    try{
      if(method==="GET"&&pathname==="/api/health"){
        try{send(res,200,{ok:true,chainId:97,tokenAddress:deps.tokenAddress,bots:await gas(),activeSessions:sessions.size,
          roundDuration:deps.sessionDurations?deps.sessionDurations.roundDuration.toString():null,
          bondDuration:deps.sessionDurations?deps.sessionDurations.bondDuration.toString():null},cors);}
        catch(e){send(res,503,{ok:false,error:e instanceof Error?e.message:String(e)},cors);} return;
      }
      if(method==="POST"&&pathname==="/api/sessions"){
        const body=await readJson(req); const raw=body.judgeAddress;
        if(typeof raw!=="string"||!isAddress(raw)){send(res,400,{error:"Invalid or missing judgeAddress"},cors);return;}
        const judgeAddress=getAddress(raw), walletKey=judgeAddress.toLowerCase();
        if(botSet.has(walletKey)){send(res,400,{error:"judgeAddress cannot match a bot address"},cors);return;}
        const active=inFlightByWallet.get(walletKey);
        if(active){await active; // dedupe: return existing session, no new token leak
          const ex=[...sessions.values()].find(s=>s.judgeAddress===judgeAddress);
          if(ex){send(res,200,{...pub(ex),deduplicated:true},cors);return;}}
        const ip=clientIp(req,trust), verdict=limiter.check(ip,walletKey);
        if(!verdict.allowed){res.setHeader("Retry-After",String(verdict.retryAfterSec));
          send(res,429,{error:`Rate limit exceeded (${verdict.scope})`,scope:verdict.scope,retryAfterSec:verdict.retryAfterSec},cors);return;}
        try{await gas();}catch(e){send(res,503,{error:e instanceof Error?e.message:"Bots low on tBNB"},cors);return;}
        limiter.record(ip,walletKey);
        const job=deps.runner.createJudgeSession({judgeAddress});
        inFlightByWallet.set(walletKey,job);
        try{
          const s=await job;
          const stored:Stored={ajoAddress:s.ajoAddress,judgeAddress:s.judgeAddress,botAddresses:s.botAddresses,
            contributionTarget:s.contributionTarget.toString(),bondTarget:s.bondTarget.toString(),
            depositPerBot:s.depositPerBot.toString(),token:randomBytes(32).toString("hex"),
            roundDuration:s.roundDuration?.toString()??null,bondDuration:s.bondDuration?.toString()??null,
            bondDeadline:s.bondDeadline?.toString()??null,roundDeadline:s.roundDeadline?.toString()??null,
            roundsSubmitted:new Set(),inFlight:new Set(),createdAt:Date.now()};
          sessions.set(s.ajoAddress.toLowerCase(),stored);
          send(res,201,{...pub(stored),sessionToken:stored.token},cors);
        }finally{inFlightByWallet.delete(walletKey);}
        return;
      }
      const m=/^\/api\/sessions\/(0x[a-fA-F0-9]{40})\/(bot-bids|settle)$/.exec(pathname);
      if(method==="POST"&&m){
        const stored=sessions.get(m[1].toLowerCase());
        if(!stored){send(res,404,{error:"Unknown judge session"},cors);return;}
        if(!tokenOk(req,stored)){send(res,403,{error:"Missing or wrong x-session-token"},cors);return;}
        if(m[2]==="settle"){
          if(stored.inFlight.has("settle")){send(res,409,{error:"settle already in flight"},cors);return;}
          stored.inFlight.add("settle");
          try{const settled=await deps.runner.settleRound(stored.ajoAddress);
            // Post-deadline settle auto-fills on-chain; refresh the
            // next round's deadline for the UI. A read failure does not
            // un-settle the round: report nulls, keep roundSettled true.
            if(deps.deadlineReader){try{const d=await deps.deadlineReader(stored.ajoAddress);
              stored.bondDeadline=d.bondDeadline?.toString()??stored.bondDeadline;
              stored.roundDeadline=d.roundDeadline?.toString()??stored.roundDeadline;}catch{/* keep prior */}}
            send(res,200,{ajoAddress:stored.ajoAddress,roundSettled:true,
              settleTxHash:(settled as {txHash?:string}|undefined)?.txHash??null,
              bondDeadline:stored.bondDeadline,roundDeadline:stored.roundDeadline},cors);}
          finally{stored.inFlight.delete("settle");}
          return;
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
        stored.inFlight.add(key); // lock BEFORE await: concurrent calls cannot both pass
        try{await deps.runner.botSubmitRoundFromDeposit(stored.ajoAddress,bids);
          stored.roundsSubmitted.add(round);
          send(res,200,{ajoAddress:stored.ajoAddress,round,botsSubmitted:3},cors);}
        finally{stored.inFlight.delete(key);}
        return;
      }
      send(res,404,{error:"Not found"},cors);
    }catch(e){const msg=e instanceof Error?e.message:String(e);
      send(res,msg.includes("JSON")||msg.includes("too large")?400:502,{error:msg},cors);}
  });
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
    factoryAddress:factoryAddressFromEnv(),factoryAbi:artifacts.factoryAbi});
  const server=createJudgeApiServer({runner,balanceReader:provider,tokenAddress,
    roundReader:async(a)=>Number(await new Contract(a,artifacts.ajoAbi,provider).currentRound()),
    sessionDurations:durations,deadlineReader,
    corsOrigin:process.env.CORS_ORIGIN??"*",trustProxy:process.env.TRUST_PROXY==="true"});
  console.log(`[v2] durations round=${durations.roundDuration}s bond=${durations.bondDuration}s verifyPotFull=${caps.hasVerifyPotFull} deadlines=${caps.hasDeadlines}`);
  server.listen(port,host,()=>console.log(`[AjoShield Bot API] http://${host}:${port} chain=97 token=${tokenAddress}`));
}
if(process.argv[1]===fileURLToPath(import.meta.url))
  startServer().catch(e=>{console.error(e instanceof Error?e.message:e);process.exit(1);});
