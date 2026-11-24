# vulnerable-app (test fixture)

Deliberately vulnerable sample code that codewarden's tests use as scanner input
(PLAN task 1.3). **Never install, build, run or deploy it.** The lockfile was written by hand
so that nothing is ever installed from it.

| Where | What is planted | What a careful reviewer concludes |
| --- | --- | --- |
| `src/server.js` `/users` | query parameter concatenated into SQL (CWE-89) | true positive |
| `src/server.js` `/audit` | a constant concatenated into SQL | false positive (nothing user-controlled) |
| `src/server.js` `/orders` | parameterised query | safe, no finding expected |
| `src/server.js` `/ping` | query parameter in a shell command (CWE-78) | true positive |
| `src/server.js` `/greeting` | user-supplied lodash template compiled (CWE-94) | true positive |
| `package-lock.json` | `lodash@4.17.20`, which has published advisories | true positive (dependency) |
| `config/credentials.local.js` | a fake GitHub-style token (`github-pat` rule) | true positive (secret) |

The credentials file is not committed. `npm run fixtures:plant` writes it (it is gitignored), and
the token is assembled at runtime by `src/test-support/fixture-secret.ts`, so the token never
appears in the repository. It is derived from a fixed phrase and has never been a credential.
