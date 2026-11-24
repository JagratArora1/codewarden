'use strict';
// Stand-in for a database client. The fixture is never run; this only has to look plausible.
module.exports = {
  query(sql, params, callback) {
    const done = typeof params === 'function' ? params : callback;
    done(null, []);
  },
};
