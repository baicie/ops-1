import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { siteFile,verifySite } from './check-p678-site.mjs';

const receipt = JSON.parse(readFileSync(siteFile));
const first=(r,name)=>r.events.find(x=>x.event===name);
const last=(r,name)=>r.events.findLast(x=>x.event===name);
test('two independent empty starts and a signed three-plugin data run',()=>{
  const v=verifySite(receipt);
  assert.equal(v.helloRepeats,2);
  assert.equal(v.retentionChecks,2);
});
for (const [name,tamper] of Object.entries({
  'unsigned production claim': d=>{d.releaseApproval=true;},
  'native signature claim': d=>{d.nativeSignaturesVerified=true;},
  'another server': d=>{d.hostOrdinal=2;},
  'reused environment': d=>{d.runs[1]=d.runs[0];},
  'interrupted run hidden': d=>{d.attempts=d.attempts.filter(a=>a.phase!=='interrupted');},
  'coordinated deletion': d=>{
    const key=d.attempts.shift().unit;
    d.postflight.checks=d.postflight.checks.filter(a=>a.unit!==key);
  },
  'retire engine too early': (_,r)=>{ r.events.splice(-4,0,r.events.pop()); },
  'incomplete postflight': d=>{d.postflight.scopesGone=false;},
  'not rootless': d=>{first(d.runs[0],'fresh').rootless=false;},
  'no enforcing profile': d=>{first(d.runs[0],'runtime').profileEnforced=false;},
  'no CPU limit': d=>{first(d.runs[1],'runtime').cpu='max 100000';},
  'unverified repository': d=>{first(d.runs[1],'immutable').ref='invalid';},
  'egress left open': (_,r)=>{last(r,'egress').blocked[0]=0;},
  'forged Hello': (_,r)=>{first(r,'hello').instance=first(r,'hello').requests[0];},
  'altered raw call count only': (_,r)=>{last(r,'confirmed').calls[0]++;},
  'altered raw data count only': (_,r)=>{last(r,'confirmed').dataCalls[2]++;},
  'missing raw count': (_,r)=>{r.events.splice(r.events.indexOf(last(r,'confirmed')),1);},
  'wrong refresh path': (_,r)=>{for(const e of r.events)if(e.event==='authorized-path'&&e.status===403)e.route='catalog';},
  'revocation no longer in original grant': (_,r)=>{last(r,'grant').grant=first(r,'workspaces').primary;},
  'no request during expiry': (_,r)=>{
    const until=r.events.indexOf(first(r,'authorization'));
    r.events.slice(0,until).filter(x=>x.event==='confirmed').at(-1).dataCalls[3]--;
  },
  'denied request forwarded': (_,r)=>{first(r,'hello').deniedForwarded=1;},
  'distinct active container': (_,r)=>{last(r,'active').containerId='0'.repeat(64);},
  'wrong browser script': (_,r)=>{first(r,'browser').scripts[0].hash='0'.repeat(64);},
  'invalid database credentials accepted': (_,r)=>{last(r,'restricted').invalidPasswordRejected=false;},
  'workspace leak': (_,r)=>{first(r,'dataset').otherRead=200;},
  'extra submit on lost response': (_,r)=>{first(r,'browser').writes++;},
  'blind replay': (_,r)=>{first(r,'browser').readBeforeRetry=false;},
  'duplicate records': (_,r)=>{first(r,'ingest').records.fill(first(r,'ingest').records[0]);},
  'grant not retired': (_,r)=>{first(r,'isolated-grants').remaining=1;},
  'write after revoke': (_,r)=>{last(r,'authorization').catalogPosts=1;},
  'expired grant accepted': (_,r)=>{first(r,'authorization').status=202;},
  'dependency bypassed': (_,r)=>{first(r,'grant-block').status=200;},
  'other service failed': (_,r)=>{first(r,'temporary-fault').hello=503;},
  'unrecovered temporary source': (_,r)=>{last(r,'fixture-state').down=true;},
  'disabled service forwarded': (_,r)=>{first(r,'disabled').forwarded=1;},
  'wrong receipt after resume': (_,r)=>{first(r,'retention').receipts.pop();},
  'reinstalled with different data': (_,r)=>{last(r,'retention').payload='sha256:'+'0'.repeat(64);},
  'uninstalled service forwarded': (_,r)=>{last(r,'uninstalled').forwarded=1;},
  'unconfirmed cleanup': (_,r)=>{first(r,'remaining').count=1;},
  'publisher still enabled': (_,r)=>{first(r,'teardown').revokedPublisher=false;},
})) {
  test('reject '+name,()=>{
    const copy=structuredClone(receipt);
    tamper(copy,copy.runs[2]);
    assert.throws(()=>verifySite(copy), assert.AssertionError);
  });
}
