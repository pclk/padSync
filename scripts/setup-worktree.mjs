#!/usr/bin/env node
// Gets a new worktree ready: npm packages for the app and the Worker, local test secrets, signing team.
// Takes a few seconds the first time and under one after that.
//
//   node scripts/setup-worktree.mjs
import { emit } from "../.claude/skills/_lib/padsync.mjs";
import { setupWorktree } from "../.claude/skills/_lib/worktree.mjs";

const { ok, steps } = await setupWorktree();
emit({ ok, steps });
