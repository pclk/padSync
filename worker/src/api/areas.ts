import { account } from "./account";
import { artifacts } from "./artifacts";
import { bridge } from "./bridge";
import { chat } from "./chat";
import { courseTools } from "./course-tools";
import { files } from "./files";
import { history } from "./history";
import { jobs } from "./jobs";
import { migrate } from "./migrate";
import { nativeAuth } from "./native-auth";
import { tokens } from "./tokens";
import type { Area } from "./types";

// Every API area. Add yours here (one import, one entry); its schema is part of the room's v1 baseline
// (worker/src/schema.ts: later table changes are migrations there), its housekeeping runs every few hours, its
// ops become callable with ctx.room(area, op, args), and its routes join the router.
//
// Conventions, so areas read alike:
// - Times are integer ms since 1970 in SQLite, ISO strings on the wire (as the Next routes sent).
// - JSON columns are text; parse on the way out.
// - Responses match the Next route they replace, byte for byte where tests pin them.
export const AREAS: Area[] = [tokens, account, files, jobs, chat, bridge, migrate, history, nativeAuth, artifacts, courseTools];
