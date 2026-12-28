// Offline review of one development site. No socket, address book, or registry access.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/is-entry-point.mjs';
import { signedSetSha256, verifySignedSet } from './check-p6-signed-set.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const folder = join(root, 'docs/design/ops-web-zeus');
export const siteSha256 = 'c5ba6e3bc89c68b1c0c8907ac39d03f27fe13bee17f4d2eaa1abd83da1205c39';
export const siteFile = join(folder, 'p678-site-acceptance.json');
const hash = b => createHash('sha256').update(b).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HELLO = 'hello-ops', CAT = 'data-catalog', INT = 'data-integration';
const plugins = [HELLO, CAT, INT];
const read = f => {
  const stat = lstatSync(f);
  assert(stat.isFile() && stat.size > 0 && stat.size < 32000000);
  return readFileSync(f);
};
const signed = read(join(folder, 'p6-signed-set.json'));
const { signed: {release, manifests}, bundles, releasePin } = JSON.parse(signed);
const byPlugin = new Map(plugins.map(k => [bundles[k].manifest.id, k]));
const all = (r, name) => r.events.filter(e => e.event === name);
function one(r, name) {
  const matches = all(r, name);
  assert.equal(matches.length, 1, name);
  return matches[0];
}
function unique(ids, pattern = uuid) {
  for (const id of ids) assert.match(id, pattern);
  assert.equal(new Set(ids).size, ids.length);
}
function verifyEngine(r, keys) {
  const engine = one(r, 'fresh');
  assert.deepEqual([engine.rootless, engine.v, engine.driver, engine.store], [true,'2','systemd','native']);
  const kernel = one(r, 'fresh-kernel');
  assert.deepEqual([kernel.nodes,kernel.packages,kernel.trust],[0,0,release.publisherFingerprint]);
  const trust = one(r, 'ed25519-verified');
  assert.deepEqual([trust.release,trust.base],[releasePin,release.base.digest]);
  assert.equal(all(r,'immutable').length,6);
  for (const key of plugins) {
    const expected = release.images[key];
    assert.equal(trust.zip[key], release.files[release.pluginZips[key]]);
    for (const [kind, item] of [['manifest',expected],['index',expected.index]]) {
      const row = all(r,'immutable').find(v => v.name === key && v.kind === kind);
      assert(row && r.events.indexOf(row) > r.events.indexOf(trust));
      assert.deepEqual([row.ref,row.descriptor,row.config],[item.ref,item.digest,manifests[key].config.digest]);
      assert.deepEqual(row.layers,[release.base.digest,expected.layer.digest]);
    }
  }
  assert.deepEqual(r.nativeManifestErrors,plugins.map(key => release.images[key].digest).sort());
  const net = one(r,'isolated');
  assert.match(net.id,hex);
  assert.deepEqual([net.internal,net.defaultRoutes,net.bridgeFilter],[true,0,true]);
  const runtime = all(r,'runtime');
  assert.deepEqual(runtime.filter(x => x.role.startsWith('preflight-')).map(x=>x.role),
    ['preflight-sink', ...keys.map(k=>'preflight-'+k)]);
  for (const item of runtime) {
    assert.match(item.id,hex);
    assert.deepEqual([item.uid,item.noNewPrivileges,item.capabilities,item.seccomp,item.readOnly,
      item.profileEnforced,item.publishedPorts],['65532',true,0,2,true,true,0]);
    assert.deepEqual([item.cpu,item.memory,item.pids],
      [item.role.startsWith('preflight-')?'25000 100000':'50000 100000','134217728','256']);
  }
  assert.deepEqual(all(r,'egress').map(v=>v.name),keys);
  for (const e of all(r,'egress')) {
    assert(e.localPositive && e.blocked.length===2 && e.blocked.every(n=>Number.isInteger(n)&&n>0));
    assert.deepEqual(e.results,['timeout','timeout']);
    assert(r.events.indexOf(e)<r.events.indexOf(kernel));
  }
}
function verifyRoutes(r, keys) {
  const nodes = all(r,'enrolled');
  assert.deepEqual(nodes.map(n=>n.key),keys);
  for (const n of nodes) assert.match(n.adapter,/^opsweave-node\/0\.0\.1\+docker-cli docker\/29\.6\.1$/);
  const active = all(r,'active');
  assert.deepEqual(active.map(v=>byPlugin.get(v.plugin)), keys.length===1?keys:[...keys,CAT,INT,CAT,INT]);
  const current = new Map();
  const previous = new Map();
  for (const event of r.events) {
    if (event.event==='active') {
      const k = byPlugin.get(event.plugin), old = previous.get(k);
      assert(!current.has(k));
      assert.equal(event.nodeId,nodes.find(n=>n.key===k).node);
      assert.deepEqual([event.nodeGeneration,event.signatureState,event.bundle,event.imageDigest,event.artifact],
        [1,'VERIFIED',release.files[release.pluginZips[k]],release.images[k].digest,bundles[k].manifest.artifactDigest]);
      assert.match(event.instanceId,uuid);
      assert.match(event.deploymentId,uuid);
      assert.equal(event.generation, (old?.generation ?? 0)+1);
      assert(event.revision>(old?.revision ?? 0));
      if (old) assert.equal(old.deploymentId,event.deploymentId);
      current.set(k,event);
      previous.set(k,event);
    }
    if (event.event==='runtime' && !event.role.startsWith('preflight-')) {
      assert.equal(event.id,current.get(event.role)?.containerId);
    }
    if (event.event==='disabled' || event.event==='uninstalled') {
      assert(current.delete(event.key));
      const [left,right]=counterPair(r,event,current.size);
      assert.deepEqual(left.calls,right.calls,'Hello forwarded after withdrawal');
      assert.deepEqual(left.dataCalls,right.dataCalls,'data forwarded after withdrawal');
      assert.equal(event.status ?? event.refused,503);
      assert.equal(event.forwarded,0);
      if (event.event==='uninstalled') assert.equal(event.stopped,true);
    }
  }
  assert.equal(current.size,0);
  for (const a of active) {
    assert(all(r,'runtime').some(v=>v.role===byPlugin.get(a.plugin) && v.id===a.containerId));
  }
  const h = one(r,'hello');
  assert.deepEqual([h.anonymous,h.viewerDisable,h.missingCsrf,h.get,h.echo,h.signedContext,h.deniedForwarded],
    [401,403,403,200,200,true,0]);
  assert.equal(h.instance,active[0].instanceId);
  assert.equal(h.requests.length,2);
  unique(h.requests);
  assert.deepEqual([h.before,h.after],[[0,0],[1,1]]);
  const before = r.events.slice(0,r.events.indexOf(h)).filter(e=>e.event==='confirmed');
  assert.deepEqual(before.slice(-4).map(e=>e.calls),[[0,0],[0,0],[0,0],[1,1]]);
  assert.equal(all(r,'confirmed').at(-1).count,0);
  assert.deepEqual(r.events.slice(-(keys.length+4)).map(x=>x.event),[
    'teardown', ...keys.map(()=>'node-stopped'), 'remaining','isolated-clean','engine-stopped']);
  const closed = one(r,'teardown');
  assert(keys.every(k=>closed[k]) && closed.privateDatabase && closed.revokedNodes && closed.revokedPublisher);
  assert.deepEqual(all(r,'node-stopped').map(e=>[e.key,e.rc]),keys.map(k=>[k,0]));
  const clean = one(r,'isolated-clean');
  assert.deepEqual([one(r,'remaining').count,clean.containers,clean.networkGone,one(r,'engine-stopped').code],[0,0,true,0]);
}
// A stop is acknowledged after two inventories. Match the two newest
// inventories to the action, including both browser and capability traffic.
function counterPair(r,e,count) {
  const preceding = r.events.slice(0,r.events.indexOf(e));
  const pair=preceding.filter(x=>x.event==='confirmed').slice(-2);
  assert.equal(pair.length,2);
  assert.deepEqual(pair.map(v=>v.count),[count,count]);
  assert(!preceding.slice(preceding.indexOf(pair[0])+1).some(x=>
    ['active','disabled','uninstalled','retention','authorization','ingest','withdraw'].includes(x.event)));
  return pair;
}

function verifyData(r) {
  const work = one(r,'workspaces');
  unique([work.primary,work.secondary]);
  const ds = one(r,'dataset');
  assert.match(ds.dataset,uuid);
  assert.deepEqual([ds.otherList,ds.otherRead],[0,404]);
  const restricted = all(r,'restricted');
  assert.deepEqual(restricted.map(v=>v.key),[CAT,INT]);
  for (const e of restricted) {
    assert.deepEqual([e.scram,e.invalidPasswordRejected,e.foreignRead,e.foreignWrite,e.platformUsers],
      [true,true,false,false,false]);
  }
  const call = all(r,'authorized-path');
  const catalog = call.filter(e=>e.route==='catalog');
  assert.deepEqual(catalog.map(e=>e.status),[201,201]);
  assert(call.findIndex(e=>e.route==='refresh' && e.status===200)>=0);
  assert(call.findIndex(e=>e.route==='refresh' && e.status===200)<call.indexOf(catalog[0]));
  const b = one(r,'browser'), i = one(r,'ingest');
  assert.deepEqual([b.errors,b.blocked,b.writes,b.before,b.readBeforeRetry],[0,0,3,[],true]);
  assert.deepEqual(b.scripts.map(x=>x.key),[CAT,INT,CAT]);
  for (const {key,hash} of b.scripts) {
    assert.equal('sha256:'+hash, JSON.parse(bundles[key].assetIndex).assets[0].sha256);
  }
  assert.deepEqual(b.shots.map(x=>x.name),['before','run','uncertain','after']);
  unique(b.shots.map(x=>x.sha256),hex);
  unique([b.run,b.lostRun,i.spec]);
  assert.deepEqual([b.run,b.after],[i.run,i.records]);
  assert.equal(i.records.length,4);
  unique(i.records);
  unique(i.receipts);
  assert.deepEqual(i.receipts,[b.lostReceipt,i.receipt].sort());
  assert.deepEqual([i.workspace,i.replayed,i.secondWrite,i.conflict],[work.primary,true,false,409]);
  for (const f of ['binding','payload']) assert.match(i[f],/^sha256:[a-f0-9]{64}$/);
  const [ack,replay]=counterPair(r,i,3);
  assert(r.events.indexOf(b)<r.events.indexOf(ack));
  assert.equal(ack.dataCalls[1],3); // one dataset, two authorized writes
  assert.equal(replay.dataCalls[1],ack.dataCalls[1]);
  assert.equal(replay.dataCalls[3]-ack.dataCalls[3],3); // replay, new spec, conflict
  const no = one(r,'requests-refused');
  assert.deepEqual([no.viewer,no.memberRemoved,no.dependency,no.code],[403,403,409,'DEPENDENCY_BLOCKED']);
  const failure = one(r,'temporary-fault');
  assert.equal(one(r,'fixture-unavailable').status,503);
  assert.deepEqual(all(r,'fixture-state').map(x=>x.down),[true,false]);
  assert.deepEqual([failure.fixture,failure.source,failure.hello,failure.catalog,failure.recovered],[503,422,200,200,200]);
  const auth = all(r,'authorization');
  assert.deepEqual(auth.map(x=>x.condition),['expired','revoked']);
  for (const e of auth) {
    assert.deepEqual([e.status,e.code,e.catalogPosts],[422,'CAPABILITY_FORBIDDEN',0]);
    const at = r.events.indexOf(e);
    const prior = r.events.slice(0,at);
    const [before,after]=counterPair(r,e,3);
    const window=prior.slice(prior.indexOf(before)+1,prior.indexOf(after));
    const denials=window.filter(x=>x.event==='authorized-path');
    assert(denials.length && denials.every(x=>x.route==='refresh' && x.status===403));
    assert.equal(after.dataCalls[1], before.dataCalls[1]);
    assert.equal(after.dataCalls[3]-before.dataCalls[3],1);
    assert.equal(after.dataCalls[1],3);
    const grant = prior.findLast(x=>x.event==='grant');
    assert(prior.indexOf(grant)<prior.indexOf(before));
    if (e.condition==='expired') assert(Date.parse(grant.expires)<=Date.parse(before.at));
    else assert.equal(grant.expires,null);
  }
  const block = one(r,'grant-block');
  assert.deepEqual([block.status,block.code,block.consumerStopped],[409,'DEPENDENCY_BLOCKED',true]);
  const lifecycle = r.events.filter(x=>['disabled','withdraw','uninstalled','retention'].includes(x.event));
  assert.deepEqual(lifecycle.map(x=>[x.event,x.key??x.operation]),[
    ['disabled',INT],['withdraw','resume'],['disabled',CAT],['retention','resume'],
    ['uninstalled',INT],['withdraw','reinstall'],['uninstalled',CAT],['retention','reinstall'],
    ['uninstalled',INT],['uninstalled',CAT],['uninstalled',HELLO]]);
  const grants = all(r,'grant');
  assert.deepEqual(grants.map(g=>g.expires!==null),[false,true,false,false,false,false]);
  assert.match(grants[0].grant,uuid);
  assert(grants.every(x=>x.workspace===work.primary && x.grant===grants[0].grant));
  for (const e of all(r,'withdraw')) assert.deepEqual([e.grant,e.status],[grants[0].grant,204]);
  for (const item of all(r,'retention')) {
    for (const f of ['workspace','records','receipts','binding','payload']) assert.deepEqual(item[f],i[f]);
  }
}
export function verifySite(data) {
  assert.equal(hash(signed),signedSetSha256);
  assert.equal(data.signedSet,signedSetSha256);
  verifySignedSet(JSON.parse(signed));
  assert.deepEqual([data.scope,data.hostOrdinal,data.releaseApproval,data.productionTraffic,data.nativeSignaturesVerified],
    ['single-isolated-host',3,false,false,false]);
  assert.deepEqual(data.isolatedSupervisor,
    {cpuQuotaPercent:75,memoryMiB:704,tasks:320,maximumSeconds:1050,privateTmp:true,privateNetwork:true});
  const post = data.postflight;
  assert(post.unitsGone && post.profilesGone && post.transientPathsGone && post.scopesGone && post.defaultEnforced);
  assert.deepEqual(data.attempts.map(a=>a.phase),['failed','failed','preflight','preflight',
    'accepted','interrupted','accepted','diagnostic','failed','failed','failed','accepted']);
  assert.deepEqual(data.attempts.filter(a=>a.issue).map(a=>a.issue),[
    'immutable manifest','immutable manifest','local-storage-exhausted','authorization','resume','resume']);
  assert.equal(data.attempts.reduce((sum,a)=>sum+a.containers,0),51);
  unique(data.attempts.map(a=>a.unit), /^ow-p6-site-[0-9a-f]{12}$/);
  assert.deepEqual(post.checks.map(c=>c.unit),data.attempts.map(a=>a.unit).sort());
  for (const a of data.attempts) {
    const check = post.checks.find(c=>c.unit===a.unit);
    assert.match(a.sha256,hex);
    assert.deepEqual([a.exitCode,a.containers],[check.exitCode,check.containers]);
    assert(Date.parse(a.first)<=Date.parse(a.last) && Date.parse(a.last)<Date.parse(post.at));
    assert(Date.parse(a.last)-Date.parse(a.first)<1050_000);
    if (a.phase==='failed' || a.phase==='interrupted') assert(a.issue);
    else assert.equal(a.exitCode,0);
  }
  assert.equal(data.runs.length,3);
  assert.deepEqual(data.attempts.filter(a=>a.phase==='accepted').map(a=>a.unit),data.runs.map(r=>r.unit));
  unique(data.runs.map(r=>r.profile),/^opsweave-p6-[0-9a-f]{24}$/);
  unique(data.runs.map(r=>one(r,'isolated').id),hex);
  unique(data.runs.flatMap(r=>all(r,'enrolled').map(n=>n.node)));
  unique(data.runs.flatMap(r=>all(r,'active').map(n=>n.containerId)),hex);
  unique(data.runs.flatMap(r=>all(r,'active').map(n=>n.activationId)));
  unique(data.runs.map(r=>one(r,'hello').instance));
  for (const [index,r] of data.runs.entries()) {
    const a=data.attempts.find(a=>a.unit===r.unit);
    assert.deepEqual([a.sha256,a.issue],[r.source,null]);
    assert(r.enforced && r.unloaded && r.baselineEnforced);
    assert.equal(r.agent,'c319c414c556ef2090b904c2bca99a041499ccdefd169e4e09958e16cb26055f');
    assert.equal(new Set(all(r,'runtime').map(v=>v.id)).size,a.containers);
    let at = a.first;
    for (const event of r.events) {
      assert.equal(event.at,new Date(event.at).toISOString());
      assert(event.at>=at && event.at<=a.last);
      at=event.at;
    }
    let totals;
    for (const row of all(r,'confirmed')) {
      const captured = [...row.calls,...(row.dataCalls??[])];
      assert.equal(captured.length,index===2?6:2);
      assert(captured.every((n,k)=>Number.isInteger(n) && n>=(totals?.[k]??0)));
      totals=captured;
    }
    const keys = index<2?[HELLO]:plugins;
    verifyEngine(r,keys);
    verifyRoutes(r,keys);
    if (index===2) {
      const seeds=one(r,'isolated-grants');
      assert.deepEqual(seeds.withdrawn,['opsweave.kernel.catalog','opsweave.pipeline.worker']);
      assert.equal(seeds.remaining,0);
      verifyData(r);
    }
  }
  return { isolatedHosts:1,helloRepeats:2,plugins:3,records:4,receipts:2,retentionChecks:2,
    retiredUnits:post.checks.length,failedOrInterrupted:data.attempts.filter(x=>x.issue).length,
    nativeSignaturesVerified:false,releaseApproval:false };
}

export function auditRaw(data, dir) {
  for (const [name,pin] of Object.entries(data.operatorScripts)) {
    assert.match(name,/^[a-z]+\.(?:py|sh|policy)$/);
    assert.equal(hash(read(join(dir,name))),pin,name);
  }
  for (const attempt of data.attempts) {
    const buf=read(join(dir,attempt.unit+'.jsonl'));
    assert.equal(hash(buf),attempt.sha256);
    const run=data.runs.find(r=>r.unit===attempt.unit);
    if (!run) continue;
    const rows=buf.toString().trim().split('\n').map(line=>JSON.parse(line));
    assert.equal(rows[0].data.files.agent,run.agent);
    assert.equal(rows[0].data.code,run.supervisor);
    assert.equal(rows[0].data.profile,run.profile);
    assert.equal(rows.at(-1).data.exitCode,0);
    const raw=rows.flatMap(({time,data:d})=>{
      if (d.controller) return [{at:time,...d.controller}];
      if (!['fresh','ed25519-verified','immutable','isolated','runtime','egress','node-listening','confirmed',
        'data-ready','authorized-path','fixture','fixture-state','fixture-unavailable','node-stopped','remaining',
        'isolated-clean','engine-stopped'].includes(d.event)) return [];
      const {utc,interfaces,...fields}=d;
      return [{at:time,...fields}];
    });
    assert.deepEqual(raw,run.events);
    for (const shot of all(run,'browser').flatMap(b=>b.shots)) {
      assert.equal(hash(read(join(dir,attempt.unit+'-shots',shot.name+'.png'))),shot.sha256);
    }
  }
  const posts=read(join(dir,'postflight.jsonl')).toString().trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(posts.find(p=>p.at===data.postflight.at),data.postflight);
}
if (isEntryPoint(import.meta.url)) {
  const args=process.argv.slice(2);
  assert(!args.length || args.length===2 && args[0]==='--evidence-dir');
  const receipt=read(siteFile);
  assert.equal(hash(receipt),siteSha256);
  const data=JSON.parse(receipt);
  const result=verifySite(data);
  for (const name of ['p6-site.py','p7-data.py','p7-browser.cjs'])
    assert.equal(hash(read(join(root,'tests/acceptance',name))),data.controllers[name]);
  if (args.length) auditRaw(data,resolve(args[1]));
  console.log(JSON.stringify({...result,privateFilesChecked:!!args.length}));
}
