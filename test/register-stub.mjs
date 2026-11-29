// Registers the test resolve hook. Usage:
//   node --import ./test/register-stub.mjs test/mock-tools.mjs
import { register } from 'node:module';

register('./stub-loader.mjs', import.meta.url);
