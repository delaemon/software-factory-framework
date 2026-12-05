// Every gate the runner knows, in cause-first order: a result earlier in this
// list can invalidate the ones after it (a failing typecheck makes every test
// result meaningless), so this order is also the order of the work.
import { secrets } from "./checks/secrets.ts";
import { typecheck } from "./checks/typecheck.ts";
import { boundary } from "./checks/boundary.ts";
import { ciParity } from "./checks/ci-parity.ts";
import { guardWeakening } from "./checks/guard-weakening.ts";
import { factoryTests } from "./checks/factory-tests.ts";
import { appTypecheck, appTest, appContract, appE2e, appLoad } from "./checks/app.ts";
import { testDetectsChange } from "./checks/test-detects-change.ts";
import { mutation } from "./checks/mutation.ts";
import type { Gate } from "./types.ts";

export const GATES: readonly Gate[] = [
  secrets,
  typecheck,
  appTypecheck,
  boundary,
  factoryTests,
  appTest,
  appContract,
  appE2e,
  appLoad,
  testDetectsChange,
  mutation,
  ciParity,
  guardWeakening,
];
