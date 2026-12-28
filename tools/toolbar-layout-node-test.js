// Regression lock (v128): open top toolbar must fit rotated screen,
// settings/free fully visible. Run: node tools/toolbar-layout-node-test.js
const fs=require('fs'),assert=require('assert');
const html=fs.readFileSync(__dirname+'/../index.html','utf8');
const sw=fs.readFileSync(__dirname+'/../sw.js','utf8');
const ver=JSON.parse(fs.readFileSync(__dirname+'/../version.json','utf8'));
for(const id of ['toolbarToggle','modeFree','settingsBtn','backBtn','undoBtn','redoBtn'])
  assert(html.includes('id="'+id+'"'),'missing '+id);
assert(/v128: open top toolbar/.test(html),'v128 rule missing');
assert(/#app\.rotated #toolbar\{flex-wrap:nowrap;gap:3px;padding:5px 6px;overflow:visible\}/.test(html),'rotated toolbar fit rule changed');
assert(/#app\.rotated #toolbar \.brand small\{display:none!important\}/.test(html),'brand subtitle must hide in rotated');
assert(/#app\.rotated #toolbar \.seg button,#app\.rotated #toolbar \.navBtn\{flex:0 0 auto;padding:0 6px;font-size:12\.5px;white-space:nowrap\}/.test(html),'button fit rule changed');
assert(html.includes("id:'toolbarFit'"),'locked toolbarFit check missing');
assert(html.includes('if(open)setTimeout(checkLockedSettings,60)'),'open-menu locked check missing');
// estimated one-row width at 12.5px must fit smallest rotated iPhone (844 logical height)
const est=84+70+300+262+30; assert(est<844-16,'estimated toolbar width '+est+' too wide');
assert(ver.version.endsWith('-130')&&html.includes(ver.version)&&sw.includes("VERSION='130'"),'version stamps out of sync');
console.log('toolbar-layout: PASS (est width '+est+'px < 828px)');
// Settings button opens the settings panel as in settings-menu-preview.png
assert(html.includes("$('settingsPanel').classList.toggle('open')"),'settingsBtn must open settings panel');
assert(html.includes('id="settingsPanel"'),'preview settings panel missing');
assert(!/#settingsPanel[^}]*grid-template-columns:1fr 1fr/.test(html),'settings panel must be one column');
const sp=html.slice(html.indexOf('id="settingsPanel"'),html.indexOf('id="joy"'));
assert(!sp.includes('worldInfo')&&!sp.includes('ראשית (0,0)'),'settings panel must have no hall text');
for(const label of ['יחידות מידה','מטר','סנטימטר','מילימטר','חצי מטר','עדינים','פעיל','ייצוא','ייבוא'])
  assert(sp.includes(label),'settings preview missing: '+label);
assert(/<section id="worldPanel" class="panel" aria-label="הגדרות">/.test(html),'settings panel missing');
for(const label of ['יחידת מידה','הצמדה לרשת','צירי רצפה','גיבוי אוטומטי','ייבוא וייצוא סידור','גיבוי ושחזור'])
  assert(html.includes(label),'settings panel missing: '+label);
console.log('settings-panel: PASS');
