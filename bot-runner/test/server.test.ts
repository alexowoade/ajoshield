import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net"; import type { Server } from "node:http";
import { SessionRateLimiter } from "../src/rateLimit.js";
import { createJudgeApiServer } from "../src/server.js";
const TOKEN="0xEd2E15B9455552C912C2622269d8cBB8004D94b1";
const JUDGE="0x9999999999999999999999999999999999999999";
const AJO="0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BOTS:[string,string,string]=["0x00000000000000000000000000000000000000b1","0x00000000000000000000000000000000000000b2","0x00000000000000000000000000000000000000b3"];
void describe("Judge API server",()=>{
  let server:Server,base="",createCalls=0,bidCalls=0,settleCalls=0,botGas=50_000_000_000_000_000n,token="";
  before(async()=>{
    server=createJudgeApiServer({tokenAddress:TOKEN,balanceReader:{getBalance:async()=>botGas},
      balanceCacheMs:0,balanceStaleMs:0, // fail-closed semantics, no cache masking
      roundReader:async()=>0,
      sessionDurations:{roundDuration:86400n,bondDuration:86400n},
      deadlineReader:async()=>({bondDeadline:111n,roundDeadline:222n}),
      limiter:new SessionRateLimiter({windowMs:60000,maxPerIp:10,maxPerWallet:1,maxGlobal:10}),
      runner:{botAddresses:BOTS,
        async createJudgeSession({judgeAddress}){createCalls++;await new Promise(r=>setTimeout(r,500));
          return{ajoAddress:AJO,judgeAddress,botAddresses:BOTS,contributionTarget:100n,bondTarget:50n,depositPerBot:450n,roundDuration:86400n,bondDuration:86400n,bondDeadline:111n,roundDeadline:100n};},
        async botSubmitRoundFromDeposit(){bidCalls++;await new Promise(r=>setTimeout(r,25));},
        async settleRound(){settleCalls++;return{txHash:"0xsettle"};}}});
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async()=>{await new Promise<void>(r=>server.close(()=>r()));});
  const rawPost=(path:string,body?:unknown,headers:Record<string,string>={})=>fetch(base+path,{method:"POST",
    headers:{"Content-Type":"application/json",...headers},body:body?JSON.stringify(body):undefined});
  // Long work returns 202+jobId (Cloudflare 524 guard); poll to result,
  // preserving the original status semantics (201 create, 200 dedupe).
  const post=async(path:string,body?:unknown,headers:Record<string,string>={})=>{
    const r=await rawPost(path,body,headers);
    if(r.status!==202)return r;
    const j=await r.json() as Record<string,unknown>;
    const token=String(j.sessionToken??headers["x-session-token"]??"");
    for(let i=0;i<200;i++){
      const pr=await fetch(`${base}/api/jobs/${j.jobId}`,{headers:{"x-session-token":token}});
      if(pr.status===202){await new Promise(res=>setTimeout(res,10));continue;}
      const pj=await pr.json() as Record<string,unknown>;
      const status=pr.ok?(path==="/api/sessions"?(j.deduplicated?200:201):200):pr.status;
      return new Response(JSON.stringify(pr.ok?pj.result:pj),{status,headers:{"Content-Type":"application/json"}});
    }
    throw new Error("job poll timeout");
  };
  void it("health fails closed when bots low",async()=>{
    const h=await fetch(base+"/api/health"); assert.equal(h.status,200);
    const hj=await h.json() as Record<string,unknown>;
    assert.equal(hj.roundDuration,"86400"); assert.equal(hj.bondDuration,"86400");
    botGas=1n; assert.equal((await fetch(base+"/api/health")).status,503);
    botGas=50_000_000_000_000_000n;
  });
  void it("session dedupe, wallet cap, token auth, round check, settle",async()=>{
    const [r1,r2]=await Promise.all([post("/api/sessions",{judgeAddress:JUDGE}),post("/api/sessions",{judgeAddress:JUDGE})]);
    assert.equal(createCalls,1);
    assert.deepEqual([r1.status,r2.status].sort(),[200,201]);
    const bodies=await Promise.all([r1.json(),r2.json()]) as Record<string,unknown>[];
    for(const b of bodies){assert.equal(b.roundDuration,"86400");assert.equal(b.bondDeadline,"111");assert.equal(b.roundDeadline,"100");}
    token=String(bodies.find(b=>b.sessionToken)?.sessionToken??"");
    assert.match(token,/^[0-9a-f]{64}$/);
    assert.equal((await post("/api/sessions",{judgeAddress:JUDGE})).status,429);
    // No token / wrong token cannot trigger bids or settle (address alone is not auth)
    assert.equal((await post(`/api/sessions/${AJO}/bot-bids`,{judgeAddress:JUDGE,round:0})).status,403);
    assert.equal((await post(`/api/sessions/${AJO}/settle`,undefined,{"x-session-token":"wrong"})).status,403);
    // Wrong round vs on-chain
    assert.equal((await post(`/api/sessions/${AJO}/bot-bids`,{round:1},{"x-session-token":token})).status,409);
    // Concurrent bids: one wins, other 409 (lock before await)
    const [b1,b2]=await Promise.all([
      post(`/api/sessions/${AJO}/bot-bids`,{round:0},{"x-session-token":token}),
      post(`/api/sessions/${AJO}/bot-bids`,{round:0},{"x-session-token":token})]);
    assert.deepEqual([b1.status,b2.status].sort(),[200,409]); assert.equal(bidCalls,1);
    const s=await post(`/api/sessions/${AJO}/settle`,undefined,{"x-session-token":token});
    assert.equal(s.status,200);
    const sj=await s.json() as Record<string,unknown>;
    assert.equal(sj.roundSettled,true); assert.equal("winner" in sj,false); assert.equal(settleCalls,1);
    assert.equal(sj.settleTxHash,"0xsettle"); assert.equal(sj.roundDeadline,"222"); // refreshed post-settle
  });
});

void describe("health balance cache (flaky RPC must not 503 funded bots)",()=>{
  const runner={botAddresses:BOTS,
    async createJudgeSession({judgeAddress}:{judgeAddress:string}){return{ajoAddress:AJO,judgeAddress,botAddresses:BOTS,contributionTarget:100n,bondTarget:50n,depositPerBot:450n,roundDuration:86400n,bondDuration:86400n};},
    async botSubmitRoundFromDeposit(){},async settleRound(){return{txHash:"0xsettle"};}};
  async function boot(reader:{getBalance(a:string):Promise<bigint>},extra:Record<string,unknown>={}){
    const s=createJudgeApiServer({tokenAddress:TOKEN,balanceReader:reader,runner,...extra});
    await new Promise<void>(r=>s.listen(0,"127.0.0.1",r));
    return{s,base:`http://127.0.0.1:${(s.address() as AddressInfo).port}`};
  }
  const close=(s:Server)=>new Promise<void>(r=>s.close(()=>r()));
  void it("caches: second health does no new RPC reads",async()=>{
    let reads=0;
    const{s,base}=await boot({getBalance:async()=>{reads++;return 50_000_000_000_000_000n;}});
    try{
      assert.equal((await fetch(base+"/api/health")).status,200);
      const afterFirst=reads; assert.equal(afterFirst,3);
      const h=await fetch(base+"/api/health"); assert.equal(h.status,200);
      const hj=await h.json() as Record<string,unknown>;
      assert.equal(reads,afterFirst); // served from cache
      assert.equal(hj.balancesStale,false);
    }finally{await close(s);}
  });
  void it("stale-while-revalidate: RPC dies after warm cache, health stays 200 flagged stale",async()=>{
    let down=false;
    const{s,base}=await boot({getBalance:async()=>{if(down)throw new Error("request timeout (code=TIMEOUT)");return 50_000_000_000_000_000n;}},
      {balanceCacheMs:10,balanceStaleMs:60_000,balanceAttempts:1});
    try{
      assert.equal((await fetch(base+"/api/health")).status,200);
      down=true;
      await new Promise(r=>setTimeout(r,25)); // cache now stale
      const h=await fetch(base+"/api/health"); assert.equal(h.status,200);
      const hj=await h.json() as Record<string,unknown>;
      assert.equal(hj.balancesStale,true);
      assert.ok(Number(hj.balanceAgeMs)>=10);
    }finally{await close(s);}
  });
  void it("cold cache + dead RPC fails closed 503; retry recovers when RPC returns",async()=>{
    let failures=99;
    const{s,base}=await boot({getBalance:async()=>{if(failures-->0)throw new Error("request timeout (code=TIMEOUT)");return 50_000_000_000_000_000n;}},
      {balanceAttempts:2});
    try{
      assert.equal((await fetch(base+"/api/health")).status,503);
      failures=3; // one full failing wave, retry wave succeeds
      assert.equal((await fetch(base+"/api/health")).status,200);
    }finally{await close(s);}
  });
  void it("per-attempt timeout: hung read does not hang health",async()=>{
    const{s,base}=await boot({getBalance:()=>new Promise<bigint>(()=>{})},
      {balanceAttempts:1,balanceTimeoutMs:50});
    try{
      const t0=Date.now();
      assert.equal((await fetch(base+"/api/health")).status,503);
      assert.ok(Date.now()-t0<2_000,"health must fail fast, not hang on RPC");
    }finally{await close(s);}
  });
});
