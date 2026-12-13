import { it, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
it("separates login limits behind one or two trusted hops and ignores a forged preceding address", async () => {
  const code = String.raw`
    import {buildApp} from './apps/api/src/app.ts';
    import {pool} from './packages/core/infrastructure/db.ts';
    import {config} from './packages/core/infrastructure/config.ts';
    import {createHash,randomBytes,randomUUID} from 'node:crypto';
    const digest=s=>createHash('sha256').update(s).digest('hex');
    const hashes=new Set();const statuses=[];
    const clients=[0,1].map(()=>{const n=randomBytes(2);return '198.19.'+n[0]+'.'+n[1];});
    const gateway='198.18.0.1', edge='198.18.0.2';
    hashes.add(digest('ip:'+gateway));
    const app=await buildApp();
    try{
      for(let i=0;i<24;i++){
        const peer=clients[i%2],email=randomUUID()+'@proxy.fixture.test';
        hashes.add(digest('email:'+email));hashes.add(digest('ip:'+peer));
        const forwarded=process.env.API_TRUST_PROXY_HOPS==='2'?peer+', '+edge:peer;
        const r=await app.inject({method:'POST',url:'/dashboard/login',remoteAddress:gateway,headers:{origin:config.webOrigin,'x-forwarded-for':'203.0.113.254, '+forwarded},payload:{email,password:'invalid fixture password'}});
        statuses.push(r.statusCode);
      }
      const counts=await pool.query('SELECT attempts FROM login_attempts WHERE key_hash=ANY($1::text[]) ORDER BY attempts',[clients.map(p=>digest('ip:'+p))]);
      console.log(JSON.stringify({statuses,attempts:counts.rows.map(r=>r.attempts)}));
    }finally{await pool.query('DELETE FROM login_attempts WHERE key_hash=ANY($1::text[])',[[...hashes]]);await app.close();await pool.end();}
  `;
  for (const hops of ["1", "2"]) {
    const result = await execute(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", code],
      {
        env: {
          ...process.env,
          API_TRUST_PROXY_HOPS: hops,
          API_TRUSTED_PROXIES: "198.18.0.1/32,198.18.0.2/32",
        },
        timeout: 30000,
      },
    );
    const state = JSON.parse(result.stdout.trim());
    expect(state.statuses).toEqual(Array(24).fill(401));
    expect(state.attempts).toEqual([12, 12]);
  }
}, 60000);
