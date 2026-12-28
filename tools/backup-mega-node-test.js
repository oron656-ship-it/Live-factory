// בדיקת מודול MEGA עם ספרייה מדומה. לא נוגע בחשבון אמיתי.
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const store = new Map();
const uploaded = [];
const deleted = [];

function makeFile(name, directory) {
  return {
    name, directory: !!directory, children: directory ? [] : undefined,
    async delete(permanent) { deleted.push([name, permanent]); },
    upload(opts, data) {
      uploaded.push([opts.name, opts.size, data.length]);
      const file = makeFile(opts.name, false);
      this.children.push(file);
      return { complete: Promise.resolve(file) };
    },
    async mkdir(name) {
      const dir = makeFile(name, true);
      this.children.push(dir);
      return dir;
    }
  };
}

const root = makeFile('root', true);
const existing = makeFile('מפעל חי', true);
existing.children.push(makeFile('גיבוי מפעל חי גרסה 51.zip', false));
for (let i = 1; i <= 4; i++) existing.children.push(makeFile('live-factory-auto-2026-01-0' + i + '.simlab', false));
root.children.push(existing);

class FakeStorage {
  constructor(opts) {
    assert.strictEqual(opts.email, 'test@example.com');
    this.root = root;
    this.ready = Promise.resolve(this);
  }
  toJSON() { return { session: 'fake-session' }; }
  async close() {}
  async reload() { return [root]; }
  async mkdir(name) { return root.mkdir(name); }
  static fromJSON(json) {
    assert.strictEqual(json.session, 'fake-session');
    const s = new FakeStorage({ email: 'test@example.com' });
    return s;
  }
}

const sandbox = {
  console, Blob, Uint8Array, Promise, Date, JSON, Error, Array, String,
  document: { createElement() { throw new Error('library should be preloaded'); }, head: { appendChild() {} } },
  localStorage: {
    getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k)
  },
  mega: { Storage: FakeStorage }
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(__dirname + '/../js/backup-mega.js', 'utf8'), sandbox);

(async () => {
  const api = sandbox.LiveFactoryMegaBackup;
  assert.strictEqual(api.isConnected(), false);
  await api.connect('test@example.com', 'secret-password', '');
  assert.strictEqual(api.isConnected(), true);
  // הסיסמה לא נשמרה בשום מפתח, וה-session לא במפתח שנכנס לגיבוי
  for (const [k, v] of store) {
    assert.ok(!v.includes('secret-password'), 'password stored in ' + k);
    assert.ok(!k.startsWith('live-factory-'), 'session key enters backup: ' + k);
  }
  const state = await api.uploadBackup(new Blob(['hello-simlab']), 'backup-1');
  assert.strictEqual(uploaded.length, 1);
  assert.ok(uploaded[0][0].startsWith('live-factory-auto-'));
  assert.strictEqual(uploaded[0][1], 12);
  assert.strictEqual(state.backupId, 'backup-1');
  assert.strictEqual(api.lastUpload().backupId, 'backup-1');
  // ניקוי: נשמרים 3 אחרונים, הישנים נמחקו, קובץ v51 לא נגעו בו
  assert.ok(deleted.length >= 2, 'old auto files not pruned: ' + JSON.stringify(deleted));
  assert.ok(!deleted.some(d => d[0].includes('גרסה 51')), 'v51 backup touched!');
  await api.disconnect();
  assert.strictEqual(api.isConnected(), false);
  console.log('MEGA MODULE PASS: connect without storing password, upload, prune to 3, v51 untouched');
})().catch(e => { console.error(e); process.exit(1); });
