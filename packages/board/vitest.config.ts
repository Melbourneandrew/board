import { defineConfig } from 'vitest/config'

import { inspectorSkill } from './scripts/inspector-skill.ts'

// The inspector's page (`inspector/`) imports board as an app does, by its name. The tsconfig's
// `paths` say that's this source, so a test of the page and the board it talks to share one copy.
export default defineConfig({ define: { BOARD_SKILL_FILES: JSON.stringify(inspectorSkill) }, resolve: { tsconfigPaths: true } })
