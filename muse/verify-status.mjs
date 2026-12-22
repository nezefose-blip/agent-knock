import {readFileSync} from 'node:fs';
const [file,id]=process.argv.slice(2);
const d=JSON.parse(readFileSync(file));
const r=d.result?.structuredContent??d.structuredContent??d;
if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)||r.id!==id||r.source!=='custom'||!['queued','sending','sent','suppressed','expired','unknown'].includes(r.state))throw Error('Receipt mismatch');
console.log(r.state);
if(r.state!=='sent')process.exitCode=2;
