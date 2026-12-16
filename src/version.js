// App version = version.json (bumped with every release; the broadcast fires when it changes). The build hash (Railway) is only shown, it does not trigger a broadcast.
const v = require('../version.json');
const build = String(process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7);
module.exports = { version: v.version, areas: Array.isArray(v.areas) ? v.areas.map(String).slice(0, 6) : [], build, label: 'v' + v.version + (build ? ' (' + build + ')' : '') };
