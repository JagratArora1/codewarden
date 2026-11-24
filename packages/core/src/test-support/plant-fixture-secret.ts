// `npm run fixtures:plant`: write the fake secret into the fixture app (gitignored file) so that
// gitleaks has something to find. Run it before scanning the fixture by hand.
import { plantFixtureSecret } from './fixture-secret.js';

process.stdout.write(`Planted the fake fixture secret in ${plantFixtureSecret()}\n`);
