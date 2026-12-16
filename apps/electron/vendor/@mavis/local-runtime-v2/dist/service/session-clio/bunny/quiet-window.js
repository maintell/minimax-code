import { getRuntimeBuildEnv } from '@mavis/config';
import { SESSION_CLIO_INACTIVITY_MS } from '@mavis/shared/session-clio';
/**
 * How long a Bunny space must stay quiet — every task session bound to it finished and no
 * new turn attributed to it — before its Session Clio epoch is sealed and its records are
 * uploaded.
 *
 * Test builds close out in ten minutes so capture → seal → upload → tagging can be verified
 * in one sitting; the production build keeps the shared 72h inactivity window. The value
 * follows the running build environment instead of one hardcoded number, and is resolved per
 * call so a host that starts a space before its environment is known still reads the
 * current one.
 *
 * Region plays no part: both cn and en run the same client lifecycle, so only the build
 * environment changes the window.
 */
const BUNNY_CLIO_TEST_QUIET_WINDOW_MS = 10 * 60_000;
/**
 * The quiet window for a build environment.
 *
 * `prod` is the online build and keeps the shared inactivity boundary. `dev`/`test` are the
 * verification builds and `staging` is the pre-release lane the internal packages ship on —
 * both are used to check the pipeline by hand, so they get the short window.
 */
export function resolveBunnyClioQuietWindowMs(buildEnv = getRuntimeBuildEnv()) {
    return buildEnv === 'prod' ? SESSION_CLIO_INACTIVITY_MS : BUNNY_CLIO_TEST_QUIET_WINDOW_MS;
}
//# sourceMappingURL=quiet-window.js.map