// Regression lock v130: today's faults must not return. Run hourly + before publish.
const fs=require('fs'),assert=require('assert'),p=__dirname+'/../';
const html=fs.readFileSync(p+'index.html','utf8'),sw=fs.readFileSync(p+'sw.js','utf8');
const ver=JSON.parse(fs.readFileSync(p+'version.json','utf8'));
const ui=fs.readFileSync(p+'js/backup-ui.js','utf8');
// menus not cut (rotated)
for(const r of [/#app\.rotated #toolbar\{[^}]*overflow:visible/,/#app\.rotated #settingsPanel\{[^}]*max-height:calc\(var\(--rot-h/,/#app\.rotated #libraryScreen\{z-index:70;padding:calc\(var\(--rot-pad\)/])
  assert(r.test(html),'rotated fit rule missing '+r);
for(const id of ['settingsBtn','modeFree','settingsPanel','libraryScreen'])
  assert(html.includes('id="'+id+'"'),'missing '+id);
// settings as preview: one column, labels, no hall text
assert(!/#settingsPanel[^}]*grid-template-columns:1fr 1fr/.test(html),'settings two columns');
const sp=html.slice(html.indexOf('id="settingsPanel"'),html.indexOf('id="joy"'));
for(const l of ['יחידות מידה','הצמדה לרשת','צירי רצפה','גיבוי אוטומטי','גיבוי ושחזור','ייבוא וייצוא'])
  assert(sp.includes(l),'settings label '+l);
assert(!sp.includes('ראשית (0,0)'),'hall text in settings');
// events & test inside settings
assert(sp.includes('id="settingsEventsBtn"')&&sp.includes('אירועים ובדיקה'),'events button in settings');
assert(html.includes('id="eventsPanel"')&&html.includes('live-factory-events-v1')&&html.includes('אירוע בדיקה'),'events panel/storage');
assert(/#app\.rotated #eventsPanel\{/.test(html),'events rotated fit');
// removed clutter stays removed
assert(!html.includes('id="saveState"')&&!html.includes('הוסף פריט בדיקה'),'clutter returned');
// gray: scene covers, locked check present
assert(html.includes("id:'noGray'")&&html.includes("id:'toolbarFit'")&&html.includes("id:'settingsPreview'"),'locked checks missing');
assert(/html,body\{[^}]*background:#cfe0ee/.test(html),'body bg changed');
// update: manual button, synced stamps, fresh version.json
assert(html.includes('סיימתי, אפשר לעדכן'),'update button text');
assert(html.includes(ver.version)&&sw.includes("VERSION='"+ver.version.split('-').pop()+"'"),'stamps out of sync');
assert(/version\.json/.test(html),'version check missing');
// backup: manual+auto conditions+MEGA+3
assert(ui.includes('AUTO_MIN_GAP_MS = 10 * 60 * 1000'),'auto gap');
assert(ui.includes('צור גיבוי מלא')||ui.includes('גיבוי מלא'),'manual backup');
assert(ui.includes('MEGA'),'mega missing');
// settings easy scroll lock v132: both-axis pan + momentum + touch isolation
assert((html.match(/-webkit-overflow-scrolling:touch;touch-action:pan-x pan-y/g)||[]).length>=2,'settings/events easy scroll missing');
assert(html.includes('#settingsPanel *,#eventsPanel *{touch-action:pan-x pan-y}'),'panel children block scroll');
assert(html.includes("'settingsPanel','eventsPanel'"),'panels touch isolation missing');
assert(html.includes("id:'settingsScroll'"),'settingsScroll locked check missing');
console.log('today-regressions: PASS');

// v133: world button/panel removed entirely, settings only; events keyboard landscape in-app
assert(!html.includes('id="worldBtn"')&&!html.includes('id="worldPanel"')&&!html.includes("$('worldBtn')"),'world returned');
assert(html.includes("id:'noWorld'"),'noWorld locked check missing');
assert(html.includes('id="eventsKeyboard"')&&html.includes('readonly inputmode="none"'),'events landscape keyboard missing');
assert(html.includes("id:'eventsKeyboardLandscape'"),'events keyboard locked check missing');
assert((html.match(/data-kb=/g)||[]).length>=40,'keyboard keys missing');
assert(html.indexOf('id="eventsCreateBtn"')<html.indexOf('id="eventsKeyboard"'),'create event button must stay visible above keyboard');
assert(html.includes('#eventsPanel:has(#eventsKeyboard.open){overflow:hidden;padding:8px 10px}'),'events panel must not scroll while typing');
assert(html.includes('#eventsKeyboard{margin-top:8px;display:none;gap:10px;direction:ltr}'),'events keyboard direction must be ltr (keys not reversed)');

// v136: whole keyboard fits, bottom row not cut
assert(html.includes('grid-template-rows:repeat(5,minmax(0,1fr))'),'keyboard rows must shrink to fit panel');
assert(html.includes('#app.rotated #eventsPanel:has(#eventsKeyboard.open)'),'rotated keyboard panel must use full visible height');

// v137: keyboard keys spaced apart, easier to type
assert(html.includes('#eventsKeyboard .kbRow{display:grid;grid-template-columns:repeat(10,1fr);gap:10px}'),'keyboard keys must have 10px spacing');

// v138: choosing settings/events closes top menu
assert(html.includes('function collapseToolbar()'),'collapseToolbar missing');
assert((html.match(/collapseToolbar\(\);/g)||[]).length>=2,'settings/events must collapse toolbar');
assert(html.includes("id:'menuClosesOnSettings'"),'menuClosesOnSettings locked check missing');
console.log('v138 menu-close: PASS');
