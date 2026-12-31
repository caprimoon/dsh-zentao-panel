import assert from 'node:assert/strict'
import { worklistPath } from '../index.js'

assert.equal(
  worklistPath('bug', 1),
  '/my-work-bug-assignedTo-0-id_desc-0-100-1.json',
  'Bug list path must include the positional param=0 segment',
)
assert.equal(
  worklistPath('task', 3, 20),
  '/my-work-task-assignedTo-0-id_desc-0-20-3.json',
  'task list path must preserve the same positional argument order',
)
assert.throws(() => worklistPath('story', 1), /unsupported worklist module/)
assert.throws(() => worklistPath('bug', 0), /invalid worklist page/)

console.log('ok: worklist path regression tests passed')
