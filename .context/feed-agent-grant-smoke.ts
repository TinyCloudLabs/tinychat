import { TinyCloudNode } from "@tinycloud/node-sdk";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const fixture = JSON.parse(readFileSync('/tmp/tc2204-node-224dd.2tuglJ/owner-fixture.json','utf8'));
const root = 'xyz.tinycloud.tinychat';
const owner = new TinyCloudNode({privateKey: fixture.privateKey,host:fixture.host,prefix:'applications',autoCreateSpace:true,autoBootstrapAccount:false,includeAccountRegistryPermissions:false,
 manifest:{manifest_version:1,app_id:root,name:'Synthetic Home owner',prefix:'',space:'applications',defaults:false,includePublicSpace:false,permissions:[
 {service:'tinycloud.sql',space:'applications',path:`${root}/feed/`,actions:['read','write','schema'],skipPrefix:true},
 {service:'tinycloud.hooks',space:'applications',path:`sql/${root}/feed/`,actions:['subscribe'],skipPrefix:true}]}});
await owner.signIn();
const agentPrivateKey = randomBytes(32).toString('hex');
const agent = new TinyCloudNode({privateKey:agentPrivateKey,host:fixture.host,prefix:'synthetic-agent-a',autoCreateSpace:true,autoBootstrapAccount:false,includeAccountRegistryPermissions:false});
await agent.signIn();
const result = await owner.delegateTo(agent.did,[
 {service:'tinycloud.sql',space:'applications',path:fixture.output,actions:['read','write'],skipPrefix:true},
 {service:'tinycloud.sql',space:'applications',path:fixture.responses,actions:['read'],skipPrefix:true},
 {service:'tinycloud.hooks',space:'applications',path:`sql/${fixture.responses}`,actions:['subscribe'],skipPrefix:true},
]);
const access = await agent.useDelegation(result.delegation);
const proof: Record<string,unknown> = {synthetic:true,host:fixture.host,agentDid:agent.did,spaceId:access.spaceId};
const write = await access.sql.db(fixture.output).execute('INSERT OR REPLACE INTO fixture_probe (id,value) VALUES (?,?)',['agent','allowed']);
if(!write.ok) throw new Error(`Output write refused: ${JSON.stringify(write.error)}`);
proof.outputWrite='allowed';
const read = await access.sql.db(fixture.responses).query('SELECT value FROM fixture_probe WHERE id = ?',['fixture']);
if(!read.ok || read.data.rows[0]?.[0] !== fixture.responses) throw new Error('Response read failed or wrong resource');
proof.responseRead='allowed';
for (const [label,resource,sql] of [
 ['responseWrite',fixture.responses,"UPDATE fixture_probe SET value='forbidden'"],
 ['responseSchema',fixture.responses,'CREATE TABLE forbidden_schema (id INTEGER)'],
 ['outputSchema',fixture.output,'CREATE TABLE forbidden_schema (id INTEGER)'],
 ['crossAgentRead',fixture.otherResponses,'SELECT * FROM fixture_probe'],
] as const) {
 const answer = label === 'crossAgentRead' ? await access.sql.db(resource).query(sql) : await access.sql.db(resource).execute(sql);
 if(answer.ok) throw new Error(`${label} unexpectedly allowed`);
 proof[label]={refused:true,code:answer.error.code,status:answer.error.meta?.status};
}
writeFileSync('/tmp/tc2204-node-224dd.2tuglJ/agent-a-fixture.json',JSON.stringify({synthetic:true,privateKey:agentPrivateKey,host:fixture.host,agentDid:agent.did,delegation:result.delegation,spaceId:fixture.spaceId,output:fixture.output,responses:fixture.responses}),{mode:0o600});
console.log(JSON.stringify(proof));
await agent.signOut();await owner.signOut();
