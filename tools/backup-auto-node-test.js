// Auto-backup fingerprint: stable for same content, changes with content.
// Run: node tools/backup-auto-node-test.js
const fs=require('fs'); global.window=globalThis;
global.document={querySelector:()=>null};
for(const f of ['backup-serializer.js','backup-integrity.js']) eval(fs.readFileSync(require('path').join(__dirname,'..','js',f),'utf8'));
global.LiveFactoryWriteCoordinator={canBackupRestore:()=>true};
global.LiveFactoryBackupSnapshot={libraryStores:[]};
global.LiveFactoryBackupArchive={}; global.LiveFactoryBackupStore={};
global.zipjs={};
eval(fs.readFileSync(require('path').join(__dirname,'..','js','backup-manager.js'),'utf8'));
(async()=>{
 const M=global.LiveFactoryBackupManager;
 const snap=()=>({capturedAt:new Date().toISOString(),localStorage:[['live-factory-a','1']],
  storeNames:['equipment'],stores:{equipment:[{id:'e1',data:new Blob(['hi'])}]}});
 const a=await M.fingerprintSnapshot(snap());
 const b=await M.fingerprintSnapshot(snap());
 const s2=snap(); s2.localStorage=[['live-factory-a','2']];
 const c=await M.fingerprintSnapshot(s2);
 console.log('same:',a===b,'changed differs:',a!==c);
 if(a!==b||a===c)process.exit(1);
})();
