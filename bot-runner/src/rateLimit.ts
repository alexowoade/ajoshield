export interface RateLimitConfig { windowMs: number; maxPerIp: number; maxPerWallet: number; maxGlobal: number; }
export type RateLimitVerdict = { allowed: true } | { allowed: false; scope: "ip"|"wallet"|"global"; retryAfterSec: number };
/** In-memory sliding window. Bypassable by IP/wallet rotation and reset on
 * restart by design; the global cap is the real tBNB drain bound. Put a
 * reverse proxy with its own limits in front for public hosting. */
export class SessionRateLimiter {
  private ipHits = new Map<string, number[]>(); private walletHits = new Map<string, number[]>();
  private globalHits: number[] = [];
  constructor(private cfg: RateLimitConfig, private now: () => number = Date.now) {}
  private prune(list: number[]|undefined, cutoff: number): number[] {
    if (!list?.length) return []; let i=0; while (i<list.length && list[i]<=cutoff) i++;
    return i===0?list:list.slice(i);
  }
  private retry(oldest:number,t:number){return Math.max(1,Math.ceil((oldest+this.cfg.windowMs-t)/1000));}
  check(ip:string,walletKey:string):RateLimitVerdict{
    const t=this.now(),cut=t-this.cfg.windowMs;
    const ipL=this.prune(this.ipHits.get(ip),cut);
    if(ipL.length>=this.cfg.maxPerIp)return{allowed:false,scope:"ip",retryAfterSec:this.retry(ipL[0],t)};
    const wL=this.prune(this.walletHits.get(walletKey),cut);
    if(wL.length>=this.cfg.maxPerWallet)return{allowed:false,scope:"wallet",retryAfterSec:this.retry(wL[0],t)};
    this.globalHits=this.prune(this.globalHits,cut);
    if(this.globalHits.length>=this.cfg.maxGlobal)return{allowed:false,scope:"global",retryAfterSec:this.retry(this.globalHits[0],t)};
    return{allowed:true};
  }
  record(ip:string,walletKey:string):void{
    const t=this.now(),cut=t-this.cfg.windowMs;
    const ipL=this.prune(this.ipHits.get(ip),cut); ipL.push(t); this.ipHits.set(ip,ipL);
    const wL=this.prune(this.walletHits.get(walletKey),cut); wL.push(t); this.walletHits.set(walletKey,wL);
    this.globalHits=this.prune(this.globalHits,cut); this.globalHits.push(t);
  }
  sweep():void{const cut=this.now()-this.cfg.windowMs;
    for(const m of [this.ipHits,this.walletHits]) for(const [k,v] of m){const f=this.prune(v,cut); f.length?m.set(k,f):m.delete(k);}
    this.globalHits=this.prune(this.globalHits,cut);}
}
