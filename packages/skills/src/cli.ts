#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { skillsMain } from "./commands.js";

export function main(argv: readonly string[] = process.argv.slice(2), out?: (s: string) => void): void {
  skillsMain(argv, out);
}

function isMain(): boolean {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
if (isMain()) main();
