// SPDX-License-Identifier: Apache-2.0
// GENERATED from proto/sessionpipe/v1/*_service.proto by tools/doors; do not edit. `npm run schemas` rewrites it.
// The command surface table compiled into the bundle for CLI, MCP, and docs.
import type { JsonSchema } from "./schemas.js";

export interface DoorMcp {
  readonly name: string;
  readonly read_only: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  readonly input_schema: JsonSchema;
}

export interface DoorCli {
  readonly name: string;
  readonly usage: string;
  readonly group: string | null;
  readonly replaces: readonly string[];
  readonly internal: boolean;
  readonly supports_json: boolean;
}

export interface DoorField {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly positional: boolean;
  readonly flag: string | null;
  readonly secret: boolean;
  readonly cli_only: boolean;
}

export interface DoorEntry {
  readonly id: string;
  readonly service: string;
  readonly method: string;
  readonly summary: string;
  readonly description: string;
  readonly doors: readonly ("cli" | "mcp" | "socket")[];
  readonly daemon: boolean;
  readonly cli: DoorCli;
  readonly errors: readonly string[];
  readonly mcp: DoorMcp | null;
  readonly fields: readonly DoorField[];
  readonly input_schema: JsonSchema;
  readonly output_schema: JsonSchema;
}

export const DOORS: readonly DoorEntry[] = [
  {
    "id": "ClientService.Connect",
    "service": "ClientService",
    "method": "Connect",
    "summary": "Pair with a receiver, install hooks, configure a sink, and backfill recent sessions in one step.",
    "description": "Pair with a receiver, install hooks, configure a sink, and backfill recent sessions in one step.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "connect",
      "usage": "connect <receiver> [--machine NAME] [--rename-machine] [--allow-downgrade] [--tier 0-3] [--mode safe|auto|inherit] [--folder DIR]… [--status-line|--no-status-line] [--no-service]",
      "group": "Set up",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "unavailable"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "receiver",
        "description": "Receiver URL or shorthand host to pair with.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "machine",
        "description": "Optional explicit machine name.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "rename_machine",
        "description": "Rename this machine if a different name is already configured.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "allow_downgrade",
        "description": "Allow pairing even if the receiver advertises a lower protocol tier.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "tier",
        "description": "Privacy tier (0 to 3) for the paired sink.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "mode",
        "description": "Control permission mode (`safe`, `auto`, or `inherit`).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "folder",
        "description": "Folders where remotely messaged sessions may run.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "status_line",
        "description": "Install Claude Code's status line integration.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "no_service",
        "description": "Skip installing the background daemon service.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "receiver": {
          "type": "string",
          "description": "Receiver URL or shorthand host to pair with."
        },
        "machine": {
          "type": "string",
          "description": "Optional explicit machine name."
        },
        "rename_machine": {
          "type": "boolean",
          "description": "Rename this machine if a different name is already configured."
        },
        "allow_downgrade": {
          "type": "boolean",
          "description": "Allow pairing even if the receiver advertises a lower protocol tier."
        },
        "tier": {
          "anyOf": [
            {
              "type": "number",
              "const": 0
            },
            {
              "type": "number",
              "const": 1
            },
            {
              "type": "number",
              "const": 2
            },
            {
              "type": "number",
              "const": 3
            }
          ],
          "description": "Privacy tier (0 to 3) for the paired sink."
        },
        "mode": {
          "type": "string",
          "description": "Control permission mode (`safe`, `auto`, or `inherit`)."
        },
        "folder": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Folders where remotely messaged sessions may run."
        },
        "status_line": {
          "type": "boolean",
          "description": "Install Claude Code's status line integration."
        },
        "no_service": {
          "type": "boolean",
          "description": "Skip installing the background daemon service."
        }
      },
      "required": [
        "receiver"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "ClientService.Install",
    "service": "ClientService",
    "method": "Install",
    "summary": "Install sessionpipe hooks for detected or named harnesses without configuring a sink.",
    "description": "Install sessionpipe hooks for detected or named harnesses without configuring a sink.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "install",
      "usage": "install [{harnesses}] [--machine NAME] [--rename-machine] [--allow-downgrade] [--backfill DAYS] [--sink URL --tier N [--exclude-folder DIR]…] [--status-line|--no-status-line]",
      "group": "Set up",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "permission_denied"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "harnesses",
        "description": "Specific harnesses to install (defaults to all detected harnesses).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "machine",
        "description": "Optional machine name to record in config.json.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "rename_machine",
        "description": "Allow changing an existing machine name.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "allow_downgrade",
        "description": "Allow configuring a sink at a lower tier than previously configured.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "backfill",
        "description": "Days of past sessions to backfill during install.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "sink",
        "description": "Optional sink URL to add during install.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "tier",
        "description": "Privacy tier (0 to 3) for `--sink`.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "status_line",
        "description": "Install Claude Code's status line integration.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "exclude_folder",
        "description": "Folders excluded from delivery when configuring `--sink`.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "harnesses": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Specific harnesses to install (defaults to all detected harnesses)."
        },
        "machine": {
          "type": "string",
          "description": "Optional machine name to record in config.json."
        },
        "rename_machine": {
          "type": "boolean",
          "description": "Allow changing an existing machine name."
        },
        "allow_downgrade": {
          "type": "boolean",
          "description": "Allow configuring a sink at a lower tier than previously configured."
        },
        "backfill": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991,
          "description": "Days of past sessions to backfill during install."
        },
        "sink": {
          "type": "string",
          "description": "Optional sink URL to add during install."
        },
        "tier": {
          "anyOf": [
            {
              "type": "number",
              "const": 0
            },
            {
              "type": "number",
              "const": 1
            },
            {
              "type": "number",
              "const": 2
            },
            {
              "type": "number",
              "const": 3
            }
          ],
          "description": "Privacy tier (0 to 3) for `--sink`."
        },
        "status_line": {
          "type": "boolean",
          "description": "Install Claude Code's status line integration."
        },
        "exclude_folder": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Folders excluded from delivery when configuring `--sink`."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "installed": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "required": [
        "installed"
      ]
    }
  },
  {
    "id": "ClientService.Uninstall",
    "service": "ClientService",
    "method": "Uninstall",
    "summary": "Remove sessionpipe hook entries from harness configurations, leaving other settings untouched.",
    "description": "Remove sessionpipe hook entries from harness configurations, leaving other settings untouched.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "uninstall",
      "usage": "uninstall [{harnesses} | --all] [--keep-state]",
      "group": "Set up",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "harnesses",
        "description": "Specific harnesses to remove hooks from.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "all",
        "description": "Remove hooks from every known harness.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "keep_state",
        "description": "Keep local state and outbox files after uninstalling.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "harnesses": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Specific harnesses to remove hooks from."
        },
        "all": {
          "type": "boolean",
          "description": "Remove hooks from every known harness."
        },
        "keep_state": {
          "type": "boolean",
          "description": "Keep local state and outbox files after uninstalling."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "removed": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "required": [
        "removed"
      ]
    }
  },
  {
    "id": "ClientService.Status",
    "service": "ClientService",
    "method": "Status",
    "summary": "Show a concise summary of installed harnesses, sinks, outbox, control daemon, and updates.",
    "description": "Show a concise summary of installed harnesses, sinks, outbox, control daemon, and updates.",
    "doors": [
      "cli",
      "mcp"
    ],
    "daemon": false,
    "cli": {
      "name": "status",
      "usage": "status [--json]",
      "group": "Check",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [],
    "mcp": {
      "name": "status",
      "read_only": true,
      "destructive": false,
      "idempotent": true,
      "input_schema": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    },
    "fields": [
      {
        "name": "json",
        "description": "Output structured JSON instead of terminal prose.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "json": {
          "type": "boolean",
          "description": "Output structured JSON instead of terminal prose."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "report": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "report"
      ]
    }
  },
  {
    "id": "ClientService.Doctor",
    "service": "ClientService",
    "method": "Doctor",
    "summary": "Run full machine diagnostics across hooks, sinks, secrets, control daemon, and installed copies.",
    "description": "Run full machine diagnostics across hooks, sinks, secrets, control daemon, and installed copies.",
    "doors": [
      "cli",
      "mcp"
    ],
    "daemon": false,
    "cli": {
      "name": "doctor",
      "usage": "doctor [--json]",
      "group": "Check",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [],
    "mcp": {
      "name": "doctor",
      "read_only": true,
      "destructive": false,
      "idempotent": true,
      "input_schema": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    },
    "fields": [
      {
        "name": "json",
        "description": "Output structured JSON instead of terminal prose.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "json": {
          "type": "boolean",
          "description": "Output structured JSON instead of terminal prose."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "report": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "report"
      ]
    }
  },
  {
    "id": "ClientService.Top",
    "service": "ClientService",
    "method": "Top",
    "summary": "Show a live local terminal dashboard of coding-agent sessions across every harness.",
    "description": "Show a live local terminal dashboard of coding-agent sessions across every harness.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "top",
      "usage": "top [--harness NAME] [--active] [--once] [--json] [--interval MS] (live local dashboard of coding agents across every harness on this computer; no server needed)",
      "group": "Check",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [
      "invalid_argument"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "harness",
        "description": "Filter to sessions from one harness name.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "active",
        "description": "Hide ended sessions initially.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "once",
        "description": "Render one snapshot and exit instead of entering interactive mode.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      },
      {
        "name": "json",
        "description": "Output structured JSON snapshot instead of terminal UI.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      },
      {
        "name": "interval",
        "description": "Refresh interval in milliseconds for interactive mode.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "harness": {
          "type": "string",
          "description": "Filter to sessions from one harness name."
        },
        "active": {
          "type": "boolean",
          "description": "Hide ended sessions initially."
        },
        "once": {
          "type": "boolean",
          "description": "Render one snapshot and exit instead of entering interactive mode."
        },
        "json": {
          "type": "boolean",
          "description": "Output structured JSON snapshot instead of terminal UI."
        },
        "interval": {
          "type": "integer",
          "minimum": 100,
          "maximum": 9007199254740991,
          "description": "Refresh interval in milliseconds for interactive mode."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "snapshot": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "snapshot"
      ]
    }
  },
  {
    "id": "ClientService.Tail",
    "service": "ClientService",
    "method": "Tail",
    "summary": "Stream or inspect local events from the machine's outbox as they happen.",
    "description": "Stream or inspect local events from the machine's outbox as they happen.",
    "doors": [
      "cli",
      "mcp"
    ],
    "daemon": false,
    "cli": {
      "name": "tail",
      "usage": "tail [--session ID] [--tier 0-3] [--harness NAME] [--all] [--json]",
      "group": "Check",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [
      "invalid_argument"
    ],
    "mcp": {
      "name": "tail",
      "read_only": true,
      "destructive": false,
      "idempotent": true,
      "input_schema": {
        "type": "object",
        "properties": {
          "session": {
            "type": "string",
            "description": "Filter to events for one session id or prefix."
          },
          "tier": {
            "anyOf": [
              {
                "type": "number",
                "const": 0
              },
              {
                "type": "number",
                "const": 1
              },
              {
                "type": "number",
                "const": 2
              },
              {
                "type": "number",
                "const": 3
              }
            ],
            "description": "Maximum privacy tier to show (0 to 3 on CLI; MCP is capped at tier 1 with PII redaction)."
          },
          "harness": {
            "type": "string",
            "description": "Filter to events from one harness name."
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 500,
            "description": "Maximum number of recent events to return in non-streaming calls (for example MCP)."
          }
        },
        "additionalProperties": false
      }
    },
    "fields": [
      {
        "name": "session",
        "description": "Filter to events for one session id or prefix.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "tier",
        "description": "Maximum privacy tier to show (0 to 3 on CLI; MCP is capped at tier 1 with PII redaction).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "harness",
        "description": "Filter to events from one harness name.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "all",
        "description": "Include all historical events currently in the outbox.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      },
      {
        "name": "json",
        "description": "Output raw JSON lines.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      },
      {
        "name": "limit",
        "description": "Maximum number of recent events to return in non-streaming calls (for example MCP).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "session": {
          "type": "string",
          "description": "Filter to events for one session id or prefix."
        },
        "tier": {
          "anyOf": [
            {
              "type": "number",
              "const": 0
            },
            {
              "type": "number",
              "const": 1
            },
            {
              "type": "number",
              "const": 2
            },
            {
              "type": "number",
              "const": 3
            }
          ],
          "description": "Maximum privacy tier to show (0 to 3 on CLI; MCP is capped at tier 1 with PII redaction)."
        },
        "harness": {
          "type": "string",
          "description": "Filter to events from one harness name."
        },
        "all": {
          "type": "boolean",
          "description": "Include all historical events currently in the outbox."
        },
        "json": {
          "type": "boolean",
          "description": "Output raw JSON lines."
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 500,
          "description": "Maximum number of recent events to return in non-streaming calls (for example MCP)."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "events": {
          "type": "array",
          "items": {
            "type": "object",
            "propertyNames": {
              "type": "string"
            },
            "additionalProperties": {}
          }
        }
      },
      "required": [
        "events"
      ]
    }
  },
  {
    "id": "ClientService.Backfill",
    "service": "ClientService",
    "method": "Backfill",
    "summary": "Queue recent historical sessions from installed harnesses into the local outbox.",
    "description": "Queue recent historical sessions from installed harnesses into the local outbox.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "backfill",
      "usage": "backfill [--days 30] [{harnesses}] (each session as session.backfill; for a tier-2 sink, also the words no hook sent of Claude Code, Codex and Grok Build sessions)",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "days",
        "description": "Number of days of historical sessions to scan.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "harnesses",
        "description": "Specific harnesses to backfill.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "days": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991,
          "description": "Number of days of historical sessions to scan."
        },
        "harnesses": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Specific harnesses to backfill."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "queued": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "queued"
      ]
    }
  },
  {
    "id": "ClientService.Forget",
    "service": "ClientService",
    "method": "Forget",
    "summary": "Delete one session locally and at sinks that see it (pass --all for every active sink).",
    "description": "Delete one session locally and at sinks that see it (pass --all for every active sink).",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "forget",
      "usage": "forget <harness> <session> [--all]",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "harness",
        "description": "Harness name owning the session to forget.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "session",
        "description": "Session identifier to delete locally and at sinks that see it (pass --all for every active sink).",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "all",
        "description": "Also send the delete notice to active sinks that exclude this session's folder.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "harness": {
          "type": "string",
          "description": "Harness name owning the session to forget."
        },
        "session": {
          "type": "string",
          "description": "Session identifier to delete locally and at sinks that see it (pass --all for every active sink)."
        },
        "all": {
          "type": "boolean",
          "description": "Also send the delete notice to active sinks that exclude this session's folder."
        }
      },
      "required": [
        "harness",
        "session"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "ClientService.Replay",
    "service": "ClientService",
    "method": "Replay",
    "summary": "Drain or replay queued events from the local outbox to configured sinks.",
    "description": "Drain or replay queued events from the local outbox to configured sinks.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "replay",
      "usage": "replay [--sink NAME] [--from-start] [--tools all|main|beat]",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "sink",
        "description": "Limit replay to one named sink.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "from_start",
        "description": "Re-send from the start of the outbox rather than from the cursor.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "tools",
        "description": "Override tool event cadence (`all`, `main`, or `beat`).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "sink": {
          "type": "string",
          "description": "Limit replay to one named sink."
        },
        "from_start": {
          "type": "boolean",
          "description": "Re-send from the start of the outbox rather than from the cursor."
        },
        "tools": {
          "type": "string",
          "description": "Override tool event cadence (`all`, `main`, or `beat`)."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "ClientService.Update",
    "service": "ClientService",
    "method": "Update",
    "summary": "Bring this whole computer up to date now, or toggle the background service's daily update.",
    "description": "Bring this whole computer up to date now, or toggle the background service's daily update.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "update",
      "usage": "update [off|on] (bring this whole computer up to date now; off/on: the background service's daily update)",
      "group": "Set up",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "unavailable",
      "permission_denied"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "action",
        "description": "Optional subcommand (`on` or `off`) to toggle automatic daily updates.",
        "required": false,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "description": "Optional subcommand (`on` or `off`) to toggle automatic daily updates."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "version": {
          "type": "string"
        }
      },
      "required": [
        "version"
      ]
    }
  },
  {
    "id": "ClientService.UpdateOff",
    "service": "ClientService",
    "method": "UpdateOff",
    "summary": "Disable automatic daily updates in the background control daemon.",
    "description": "Disable automatic daily updates in the background control daemon.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "update off",
      "usage": "update off",
      "group": "Set up",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "update_check": {
          "type": "boolean"
        }
      },
      "required": [
        "update_check"
      ]
    }
  },
  {
    "id": "ClientService.UpdateOn",
    "service": "ClientService",
    "method": "UpdateOn",
    "summary": "Enable automatic daily updates in the background control daemon.",
    "description": "Enable automatic daily updates in the background control daemon.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "update on",
      "usage": "update on",
      "group": "Set up",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "update_check": {
          "type": "boolean"
        }
      },
      "required": [
        "update_check"
      ]
    }
  },
  {
    "id": "ClientService.Reinstall",
    "service": "ClientService",
    "method": "Reinstall",
    "summary": "Repair installation by replacing every local copy with one clean latest release.",
    "description": "Repair installation by replacing every local copy with one clean latest release.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "reinstall",
      "usage": "reinstall [--dry-run] [--yes] (repair: find every copy of sessionpipe on this computer, install the newest release fresh, move the hooks and the background service onto it, remove the rest; pairings and settings are kept)",
      "group": "Set up",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "refused",
      "unavailable"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "dry_run",
        "description": "Print what reinstall would change without modifying the machine.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "yes",
        "description": "Proceed without an interactive confirmation prompt.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "dry_run": {
          "type": "boolean",
          "description": "Print what reinstall would change without modifying the machine."
        },
        "yes": {
          "type": "boolean",
          "description": "Proceed without an interactive confirmation prompt."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "version": {
          "type": "string"
        }
      },
      "required": [
        "version"
      ]
    }
  },
  {
    "id": "ClientService.Titles",
    "service": "ClientService",
    "method": "Titles",
    "summary": "Show or manage remote Claude Code session title fetching.",
    "description": "Show or manage remote Claude Code session title fetching.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "titles",
      "usage": "titles [on|off|refresh] [--days 30] (on: name Claude Code sessions as claude.ai does, reading Claude Code's sign-in; off by default)",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [
      {
        "name": "action",
        "description": "Optional subcommand (`on`, `off`, or `refresh`).",
        "required": false,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "days",
        "description": "Number of days of sessions to refresh when turning on or refreshing.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "description": "Optional subcommand (`on`, `off`, or `refresh`)."
        },
        "days": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991,
          "description": "Number of days of sessions to refresh when turning on or refreshing."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "enabled": {
          "type": "boolean"
        }
      },
      "required": [
        "enabled"
      ]
    }
  },
  {
    "id": "ClientService.TitlesOn",
    "service": "ClientService",
    "method": "TitlesOn",
    "summary": "Enable remote session title fetching and refresh recent sessions.",
    "description": "Enable remote session title fetching and refresh recent sessions.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "titles on",
      "usage": "titles on [--days 30]",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [
      {
        "name": "days",
        "description": "Number of days of recent Claude Code sessions to name.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "days": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991,
          "description": "Number of days of recent Claude Code sessions to name."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "enabled": {
          "type": "boolean"
        }
      },
      "required": [
        "enabled"
      ]
    }
  },
  {
    "id": "ClientService.TitlesOff",
    "service": "ClientService",
    "method": "TitlesOff",
    "summary": "Disable remote session title fetching.",
    "description": "Disable remote session title fetching.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "titles off",
      "usage": "titles off",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "enabled": {
          "type": "boolean"
        }
      },
      "required": [
        "enabled"
      ]
    }
  },
  {
    "id": "ClientService.TitlesRefresh",
    "service": "ClientService",
    "method": "TitlesRefresh",
    "summary": "Refresh remote session titles for recent Claude Code sessions.",
    "description": "Refresh remote session titles for recent Claude Code sessions.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "titles refresh",
      "usage": "titles refresh [--days 30]",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [
      {
        "name": "days",
        "description": "Number of days of recent Claude Code sessions to refresh.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "days": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991,
          "description": "Number of days of recent Claude Code sessions to refresh."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "updated": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "updated"
      ]
    }
  },
  {
    "id": "ClientService.Mcp",
    "service": "ClientService",
    "method": "Mcp",
    "summary": "Serve sessionpipe's MCP-enabled tools over stdio using JSON-RPC 2.0.",
    "description": "Serve sessionpipe's MCP-enabled tools over stdio using JSON-RPC 2.0.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "mcp",
      "usage": "mcp (stdio MCP server exposing sessionpipe tools generated from proto)",
      "group": "Agents asking agents",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "ClientService.Version",
    "service": "ClientService",
    "method": "Version",
    "summary": "Print the installed sessionpipe version.",
    "description": "Print the installed sessionpipe version.",
    "doors": [
      "cli",
      "mcp"
    ],
    "daemon": false,
    "cli": {
      "name": "version",
      "usage": "version (print the installed version)",
      "group": null,
      "replaces": [
        "--version",
        "-v"
      ],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": {
      "name": "version",
      "read_only": true,
      "destructive": false,
      "idempotent": true,
      "input_schema": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    },
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "version": {
          "type": "string"
        }
      },
      "required": [
        "version"
      ]
    }
  },
  {
    "id": "ClientService.Worker",
    "service": "ClientService",
    "method": "Worker",
    "summary": "Internal worker entry point that processes one queued hook job file.",
    "description": "Internal worker entry point that processes one queued hook job file.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "worker",
      "usage": "worker <job-file> (internal: process one queued job)",
      "group": null,
      "replaces": [],
      "internal": true,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [
      {
        "name": "job_file",
        "description": "Path to the queued hook job file.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "job_file": {
          "type": "string",
          "description": "Path to the queued hook job file."
        }
      },
      "required": [
        "job_file"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "ClientService.Hook",
    "service": "ClientService",
    "method": "Hook",
    "summary": "Internal hook entry point invoked directly by harnesses via dist/hook.js.",
    "description": "Internal hook entry point invoked directly by harnesses via dist/hook.js.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "hook",
      "usage": "hook (internal: harnesses run dist/hook.js directly)",
      "group": null,
      "replaces": [],
      "internal": true,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "SinkService.Add",
    "service": "SinkService",
    "method": "Add",
    "summary": "Add an HTTP receiver, OTLP collector, file, or stdout sink to config.json.",
    "description": "Add an HTTP receiver, OTLP collector, file, or stdout sink to config.json.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "sink add",
      "usage": "sink add <url|otlp:URL|file:PATH|stdout> [--tier 0-3] [--token T] [--secret S] [--header K:V]… [--exclude-folder DIR]… [--pii] [--tools all|main|beat] [--name N]",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "unavailable"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "url",
        "description": "Destination URL (`https://...`, `file:PATH`, or `stdout`).",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "tier",
        "description": "Maximum privacy tier for this sink (0 to 3).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "token",
        "description": "Bearer token for an HTTP receiver.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": true,
        "cli_only": false
      },
      {
        "name": "secret",
        "description": "Standard Webhooks signing secret (`whsec_...`).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": true,
        "cli_only": false
      },
      {
        "name": "pii",
        "description": "Enable PII redaction for this sink.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "tools",
        "description": "Tool event cadence (`all`, `main`, or `beat`).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "name",
        "description": "Explicit sink name.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "header",
        "description": "Repeatable OTLP HTTP header (`Name: Value` or `Name=Value`).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": true,
        "cli_only": false
      },
      {
        "name": "exclude_folder",
        "description": "Repeatable folder whose sessions are never sent to this sink.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "url": {
          "type": "string",
          "description": "Destination URL (`https://...`, `file:PATH`, or `stdout`)."
        },
        "tier": {
          "anyOf": [
            {
              "type": "number",
              "const": 0
            },
            {
              "type": "number",
              "const": 1
            },
            {
              "type": "number",
              "const": 2
            },
            {
              "type": "number",
              "const": 3
            }
          ],
          "description": "Maximum privacy tier for this sink (0 to 3)."
        },
        "token": {
          "type": "string",
          "description": "Bearer token for an HTTP receiver."
        },
        "secret": {
          "type": "string",
          "description": "Standard Webhooks signing secret (`whsec_...`)."
        },
        "pii": {
          "type": "boolean",
          "description": "Enable PII redaction for this sink."
        },
        "tools": {
          "type": "string",
          "description": "Tool event cadence (`all`, `main`, or `beat`)."
        },
        "name": {
          "type": "string",
          "description": "Explicit sink name."
        },
        "header": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Repeatable OTLP HTTP header (`Name: Value` or `Name=Value`)."
        },
        "exclude_folder": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Repeatable folder whose sessions are never sent to this sink."
        }
      },
      "required": [
        "url"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string"
        }
      },
      "required": [
        "name"
      ]
    }
  },
  {
    "id": "SinkService.List",
    "service": "SinkService",
    "method": "List",
    "summary": "List every configured event sink and its privacy tier.",
    "description": "List every configured event sink and its privacy tier.",
    "doors": [
      "cli",
      "mcp"
    ],
    "daemon": false,
    "cli": {
      "name": "sink list",
      "usage": "sink list",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [],
    "mcp": {
      "name": "sink_list",
      "read_only": true,
      "destructive": false,
      "idempotent": true,
      "input_schema": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    },
    "fields": [
      {
        "name": "json",
        "description": "Output structured JSON instead of terminal prose.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "json": {
          "type": "boolean",
          "description": "Output structured JSON instead of terminal prose."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "sinks": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "name": {
                "type": "string"
              },
              "url": {
                "type": "string"
              },
              "tier": {
                "type": "integer",
                "minimum": -9007199254740991,
                "maximum": 9007199254740991
              },
              "pii": {
                "type": "boolean"
              },
              "token_in": {
                "type": "string",
                "enum": [
                  "keychain",
                  "secret-service"
                ]
              },
              "tools": {
                "type": "string",
                "enum": [
                  "all",
                  "main",
                  "beat"
                ]
              },
              "paused": {
                "type": "string"
              },
              "exclude_folders": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            },
            "required": [
              "name",
              "url",
              "tier"
            ]
          }
        }
      },
      "required": [
        "sinks"
      ]
    }
  },
  {
    "id": "SinkService.Remove",
    "service": "SinkService",
    "method": "Remove",
    "summary": "Remove a named sink from config.json and delete its stored credentials.",
    "description": "Remove a named sink from config.json and delete its stored credentials.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "sink remove",
      "usage": "sink remove <name>",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "name",
        "description": "Name of the sink to remove.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "Name of the sink to remove."
        }
      },
      "required": [
        "name"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "removed": {
          "type": "boolean"
        }
      },
      "required": [
        "removed"
      ]
    }
  },
  {
    "id": "SinkService.Test",
    "service": "SinkService",
    "method": "Test",
    "summary": "Send one test heartbeat event to a named sink and report whether it succeeded.",
    "description": "Send one test heartbeat event to a named sink and report whether it succeeded.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "sink test",
      "usage": "sink test <name>",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "not_found",
      "unavailable"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "name",
        "description": "Name of the sink to test.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "Name of the sink to test."
        }
      },
      "required": [
        "name"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "SinkService.Exclude",
    "service": "SinkService",
    "method": "Exclude",
    "summary": "Show or change folders excluded from delivery to a named sink.",
    "description": "Show or change folders excluded from delivery to a named sink.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "sink exclude",
      "usage": "sink exclude <name> [add|remove <dir>… | clear]",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "name",
        "description": "Name of the sink whose excluded folders to inspect or edit.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "action",
        "description": "Optional subcommand (`add`, `remove`, or `clear`).",
        "required": false,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "folder",
        "description": "Folders to add to or remove from the sink's exclusion list.",
        "required": false,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "Name of the sink whose excluded folders to inspect or edit."
        },
        "action": {
          "type": "string",
          "description": "Optional subcommand (`add`, `remove`, or `clear`)."
        },
        "folder": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Folders to add to or remove from the sink's exclusion list."
        }
      },
      "required": [
        "name"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string"
        },
        "exclude_folders": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "required": [
        "name"
      ]
    }
  },
  {
    "id": "SecretsService.Status",
    "service": "SecretsService",
    "method": "Status",
    "summary": "Show which secret store currently holds each sink's credentials.",
    "description": "Show which secret store currently holds each sink's credentials.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "secrets",
      "usage": "secrets [move keychain|secret-service|file]",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "store": {
          "type": "string"
        }
      },
      "required": [
        "store"
      ]
    }
  },
  {
    "id": "SecretsService.Move",
    "service": "SecretsService",
    "method": "Move",
    "summary": "Move stored sink tokens and signing secrets to keychain, secret-service, or config.json.",
    "description": "Move stored sink tokens and signing secrets to keychain, secret-service, or config.json.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "secrets move",
      "usage": "secrets move keychain|secret-service|file",
      "group": "Where events go",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "unavailable"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "store",
        "description": "Destination secret store (`keychain`, `secret-service`, or `file`).",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "store": {
          "type": "string",
          "description": "Destination secret store (`keychain`, `secret-service`, or `file`)."
        }
      },
      "required": [
        "store"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "moved": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "moved"
      ]
    }
  },
  {
    "id": "ControlService.Pair",
    "service": "ControlService",
    "method": "Pair",
    "summary": "Pair with a receiver at this terminal and enroll a trusted device key.",
    "description": "Pair with a receiver at this terminal and enroll a trusted device key.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "control pair",
      "usage": "control pair <receiver> [--folder DIR]… [--mode safe|auto|inherit] [--tier 0-3] [--token T] [--name N] [--no-service]",
      "group": "Messages from your devices",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "unavailable"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "receiver",
        "description": "Receiver URL to pair with.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "folder",
        "description": "Allowed project folders where messaged sessions may run.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "mode",
        "description": "Control permission mode (`safe`, `auto`, or `inherit`).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "tier",
        "description": "Privacy tier (0 to 3).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "token",
        "description": "Optional bearer token for the receiver.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": true,
        "cli_only": false
      },
      {
        "name": "name",
        "description": "Explicit receiver name.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "no_service",
        "description": "Skip installing the background service.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "receiver": {
          "type": "string",
          "description": "Receiver URL to pair with."
        },
        "folder": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Allowed project folders where messaged sessions may run."
        },
        "mode": {
          "type": "string",
          "description": "Control permission mode (`safe`, `auto`, or `inherit`)."
        },
        "tier": {
          "anyOf": [
            {
              "type": "number",
              "const": 0
            },
            {
              "type": "number",
              "const": 1
            },
            {
              "type": "number",
              "const": 2
            },
            {
              "type": "number",
              "const": 3
            }
          ],
          "description": "Privacy tier (0 to 3)."
        },
        "token": {
          "type": "string",
          "description": "Optional bearer token for the receiver."
        },
        "name": {
          "type": "string",
          "description": "Explicit receiver name."
        },
        "no_service": {
          "type": "boolean",
          "description": "Skip installing the background service."
        }
      },
      "required": [
        "receiver"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "ControlService.Mode",
    "service": "ControlService",
    "method": "Mode",
    "summary": "Set the machine's control permission mode (`auto`, `safe`, or `inherit`).",
    "description": "Set the machine's control permission mode (`auto`, `safe`, or `inherit`).",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "control mode",
      "usage": "control mode auto|safe|inherit",
      "group": "Messages from your devices",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "mode",
        "description": "Control permission mode (`auto`, `safe`, or `inherit`).",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "mode": {
          "type": "string",
          "description": "Control permission mode (`auto`, `safe`, or `inherit`)."
        }
      },
      "required": [
        "mode"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "mode": {
          "type": "string"
        }
      },
      "required": [
        "mode"
      ]
    }
  },
  {
    "id": "ControlService.Status",
    "service": "ControlService",
    "method": "Status",
    "summary": "Show the background control daemon's live status, paired receivers, and held sessions.",
    "description": "Show the background control daemon's live status, paired receivers, and held sessions.",
    "doors": [
      "cli",
      "mcp",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "control status",
      "usage": "control status",
      "group": "Messages from your devices",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [
      "daemon_offline"
    ],
    "mcp": {
      "name": "control_status",
      "read_only": true,
      "destructive": false,
      "idempotent": true,
      "input_schema": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    },
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "running": {
          "type": "boolean"
        },
        "status": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "running"
      ]
    }
  },
  {
    "id": "ControlService.Keys",
    "service": "ControlService",
    "method": "Keys",
    "summary": "List the device public keys trusted by this machine.",
    "description": "List the device public keys trusted by this machine.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "control keys",
      "usage": "control keys [remove <id>]",
      "group": "Messages from your devices",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "keys": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "required": [
        "keys"
      ]
    }
  },
  {
    "id": "ControlService.KeysRemove",
    "service": "ControlService",
    "method": "KeysRemove",
    "summary": "Revoke a trusted device key by its identifier.",
    "description": "Revoke a trusted device key by its identifier.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "control keys remove",
      "usage": "control keys remove <id>",
      "group": "Messages from your devices",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "id",
        "description": "Identifier of the trusted key to revoke.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "description": "Identifier of the trusted key to revoke."
        }
      },
      "required": [
        "id"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "removed": {
          "type": "boolean"
        }
      },
      "required": [
        "removed"
      ]
    }
  },
  {
    "id": "ControlService.Off",
    "service": "ControlService",
    "method": "Off",
    "summary": "Stop taking remote control messages from one or all paired receivers.",
    "description": "Stop taking remote control messages from one or all paired receivers.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "control off",
      "usage": "control off [<receiver>]",
      "group": "Messages from your devices",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [
      {
        "name": "receiver",
        "description": "Optional receiver URL or name to disconnect (all receivers when omitted).",
        "required": false,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "receiver": {
          "type": "string",
          "description": "Optional receiver URL or name to disconnect (all receivers when omitted)."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "ControlService.Run",
    "service": "ControlService",
    "method": "Run",
    "summary": "Run the control daemon in the foreground (used by launchd, systemd, or manual runs).",
    "description": "Run the control daemon in the foreground (used by launchd, systemd, or manual runs).",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "control run",
      "usage": "control run",
      "group": "Messages from your devices",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "PoolService.Status",
    "service": "PoolService",
    "method": "Status",
    "summary": "Show the account pool in priority order and the quota room each account has left.",
    "description": "Show the account pool in priority order and the quota room each account has left.",
    "doors": [
      "cli",
      "mcp",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "pool",
      "usage": "pool [--json] (the account pool: the accounts in order and the room each has left)",
      "group": "Several Claude accounts",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [],
    "mcp": {
      "name": "pool",
      "read_only": true,
      "destructive": false,
      "idempotent": true,
      "input_schema": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    },
    "fields": [
      {
        "name": "json",
        "description": "Output structured JSON instead of terminal prose.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "json": {
          "type": "boolean",
          "description": "Output structured JSON instead of terminal prose."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "status": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "status"
      ]
    }
  },
  {
    "id": "PoolService.On",
    "service": "PoolService",
    "method": "On",
    "summary": "Point every Claude Code on this machine at the pool and install the daemon service if missing.",
    "description": "Point every Claude Code on this machine at the pool and install the daemon service if missing.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "pool on",
      "usage": "pool on (point every Claude Code on this machine at the pool; installs the daemon's service if missing)",
      "group": "Several Claude accounts",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "detail"
      ]
    }
  },
  {
    "id": "PoolService.Off",
    "service": "PoolService",
    "method": "Off",
    "summary": "Remove pool routing from Claude Code settings while keeping configured accounts intact.",
    "description": "Remove pool routing from Claude Code settings while keeping configured accounts intact.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "pool off",
      "usage": "pool off (remove exactly what `pool on` wrote; the accounts stay)",
      "group": "Several Claude accounts",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "detail"
      ]
    }
  },
  {
    "id": "PoolService.Add",
    "service": "PoolService",
    "method": "Add",
    "summary": "Add an account to the pool by importing local logins or completing a browser login.",
    "description": "Add an account to the pool by importing local logins or completing a browser login.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "pool add",
      "usage": "pool add --import | --login [--code -]",
      "group": "Several Claude accounts",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "import_logins",
        "description": "Import existing local Claude Code logins.",
        "required": false,
        "positional": false,
        "flag": "--import",
        "secret": false,
        "cli_only": false
      },
      {
        "name": "login",
        "description": "Start an interactive OAuth login flow.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "code",
        "description": "Authorization code pasted from the login callback.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": true,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "import_logins": {
          "type": "boolean",
          "description": "Import existing local Claude Code logins."
        },
        "login": {
          "type": "boolean",
          "description": "Start an interactive OAuth login flow."
        },
        "code": {
          "type": "string",
          "description": "Authorization code pasted from the login callback."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "detail"
      ]
    }
  },
  {
    "id": "PoolService.Remove",
    "service": "PoolService",
    "method": "Remove",
    "summary": "Remove an account from the pool by id or email.",
    "description": "Remove an account from the pool by id or email.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "pool remove",
      "usage": "pool remove <id|email>",
      "group": "Several Claude accounts",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "account",
        "description": "Account id or email address to remove.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "account": {
          "type": "string",
          "description": "Account id or email address to remove."
        }
      },
      "required": [
        "account"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "detail"
      ]
    }
  },
  {
    "id": "PoolService.Enable",
    "service": "PoolService",
    "method": "Enable",
    "summary": "Enable a disabled pool account so requests can route to it.",
    "description": "Enable a disabled pool account so requests can route to it.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "pool enable",
      "usage": "pool enable <id|email>",
      "group": "Several Claude accounts",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "account",
        "description": "Account id or email address to enable.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "account": {
          "type": "string",
          "description": "Account id or email address to enable."
        }
      },
      "required": [
        "account"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "detail"
      ]
    }
  },
  {
    "id": "PoolService.Disable",
    "service": "PoolService",
    "method": "Disable",
    "summary": "Disable a pool account without removing its credentials.",
    "description": "Disable a pool account without removing its credentials.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "pool disable",
      "usage": "pool disable <id|email>",
      "group": "Several Claude accounts",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "account",
        "description": "Account id or email address to disable.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "account": {
          "type": "string",
          "description": "Account id or email address to disable."
        }
      },
      "required": [
        "account"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "detail"
      ]
    }
  },
  {
    "id": "PoolService.Order",
    "service": "PoolService",
    "method": "Order",
    "summary": "Set the complete priority order for accounts in the pool.",
    "description": "Set the complete priority order for accounts in the pool.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "pool order",
      "usage": "pool order <id|email>… (the complete order)",
      "group": "Several Claude accounts",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "order",
        "description": "Complete ordered list of account ids or emails.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "order": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Complete ordered list of account ids or emails."
        }
      },
      "required": [
        "order"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "detail"
      ]
    }
  },
  {
    "id": "PoolService.Refresh",
    "service": "PoolService",
    "method": "Refresh",
    "summary": "Read fresh quota usage from the vendor for one or all pool accounts now.",
    "description": "Read fresh quota usage from the vendor for one or all pool accounts now.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "pool refresh",
      "usage": "pool refresh [<id|email>] (read usage from the vendor now)",
      "group": "Several Claude accounts",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [
      {
        "name": "account",
        "description": "Optional account id or email to refresh (all accounts when omitted).",
        "required": false,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "account": {
          "type": "string",
          "description": "Optional account id or email to refresh (all accounts when omitted)."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "detail"
      ]
    }
  },
  {
    "id": "AgentService.Ask",
    "service": "AgentService",
    "method": "Ask",
    "summary": "Hand a task to another coding agent on this machine and return its answer.",
    "description": "Hand a task to another coding agent on this machine and return its answer.",
    "doors": [
      "cli",
      "mcp",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "ask",
      "usage": "ask <agent|harness:id> \"<task>\" [--cwd DIR] [--permission read|safe] [--model M] [--json] [--quiet] (or: ask on|off|status|setup)",
      "group": "Agents asking agents",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [
      "invalid_argument",
      "refused",
      "daemon_offline",
      "unavailable"
    ],
    "mcp": {
      "name": "ask",
      "read_only": false,
      "destructive": false,
      "idempotent": false,
      "input_schema": {
        "type": "object",
        "properties": {
          "target": {
            "type": "string",
            "minLength": 1,
            "description": "Target harness name (`codex`, `claude-code`, ...) or existing session ref (`<harness>:<id>`)."
          },
          "task": {
            "type": "string",
            "minLength": 1,
            "maxLength": 20000,
            "description": "Task prompt to send to the target agent (1 to 20,000 characters)."
          },
          "cwd": {
            "type": "string",
            "description": "Absolute working directory for the delegated task (defaults to caller's cwd)."
          },
          "permission": {
            "type": "string",
            "enum": [
              "read",
              "safe"
            ],
            "description": "Permission ceiling narrower than the machine's mode (`read` or `safe`)."
          },
          "model": {
            "type": "string",
            "maxLength": 128,
            "description": "Optional model identifier to pass to the target harness."
          }
        },
        "required": [
          "target",
          "task"
        ],
        "additionalProperties": false
      }
    },
    "fields": [
      {
        "name": "target",
        "description": "Target harness name (`codex`, `claude-code`, ...) or existing session ref (`<harness>:<id>`).",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "task",
        "description": "Task prompt to send to the target agent (1 to 20,000 characters).",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "cwd",
        "description": "Absolute working directory for the delegated task (defaults to caller's cwd).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "permission",
        "description": "Permission ceiling narrower than the machine's mode (`read` or `safe`).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "model",
        "description": "Optional model identifier to pass to the target harness.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "json",
        "description": "Output structured JSON instead of plain answer text.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      },
      {
        "name": "quiet",
        "description": "Suppress progress lines on stderr.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": true
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "minLength": 1,
          "description": "Target harness name (`codex`, `claude-code`, ...) or existing session ref (`<harness>:<id>`)."
        },
        "task": {
          "type": "string",
          "minLength": 1,
          "maxLength": 20000,
          "description": "Task prompt to send to the target agent (1 to 20,000 characters)."
        },
        "cwd": {
          "type": "string",
          "description": "Absolute working directory for the delegated task (defaults to caller's cwd)."
        },
        "permission": {
          "type": "string",
          "enum": [
            "read",
            "safe"
          ],
          "description": "Permission ceiling narrower than the machine's mode (`read` or `safe`)."
        },
        "model": {
          "type": "string",
          "maxLength": 128,
          "description": "Optional model identifier to pass to the target harness."
        },
        "json": {
          "type": "boolean",
          "description": "Output structured JSON instead of plain answer text."
        },
        "quiet": {
          "type": "boolean",
          "description": "Suppress progress lines on stderr."
        }
      },
      "required": [
        "target",
        "task"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ask_id": {
          "type": "string"
        },
        "session": {
          "type": "string"
        },
        "text": {
          "type": "string"
        },
        "ms": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "ask_id",
        "session",
        "text",
        "ms"
      ]
    }
  },
  {
    "id": "AgentService.AskOn",
    "service": "AgentService",
    "method": "AskOn",
    "summary": "Allow local coding sessions to ask another agent on this machine.",
    "description": "Allow local coding sessions to ask another agent on this machine.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "ask on",
      "usage": "ask on [--no-service] [--yes] (sessions here may ask another agent; the daemon runs even with no receiver; the person's command, --yes from inside a session)",
      "group": "Agents asking agents",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "refused"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "no_service",
        "description": "Skip installing the background daemon service.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "yes",
        "description": "Confirm enabling `ask` when invoked from inside a harness session.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "no_service": {
          "type": "boolean",
          "description": "Skip installing the background daemon service."
        },
        "yes": {
          "type": "boolean",
          "description": "Confirm enabling `ask` when invoked from inside a harness session."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "enabled": {
          "type": "boolean"
        }
      },
      "required": [
        "enabled"
      ]
    }
  },
  {
    "id": "AgentService.AskOff",
    "service": "AgentService",
    "method": "AskOff",
    "summary": "Disallow local coding sessions from asking another agent on this machine.",
    "description": "Disallow local coding sessions from asking another agent on this machine.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "ask off",
      "usage": "ask off (no session here may ask another agent)",
      "group": "Agents asking agents",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "enabled": {
          "type": "boolean"
        }
      },
      "required": [
        "enabled"
      ]
    }
  },
  {
    "id": "AgentService.AskStatus",
    "service": "AgentService",
    "method": "AskStatus",
    "summary": "Show whether agent-to-agent `ask` is enabled, which agents are reachable, and allowed folders.",
    "description": "Show whether agent-to-agent `ask` is enabled, which agents are reachable, and allowed folders.",
    "doors": [
      "cli",
      "mcp"
    ],
    "daemon": false,
    "cli": {
      "name": "ask status",
      "usage": "ask status (on or off, the daemon, the agents it can ask, the folders they may run in)",
      "group": "Agents asking agents",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [],
    "mcp": {
      "name": "ask_status",
      "read_only": true,
      "destructive": false,
      "idempotent": true,
      "input_schema": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    },
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "status": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "status"
      ]
    }
  },
  {
    "id": "AgentService.AskSetup",
    "service": "AgentService",
    "method": "AskSetup",
    "summary": "Write or remove agent instructions for `sessionpipe ask` in ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md.",
    "description": "Write or remove agent instructions for `sessionpipe ask` in ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "ask setup",
      "usage": "ask setup [--remove] (write the section into ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md, or take it out)",
      "group": "Agents asking agents",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [
      {
        "name": "remove",
        "description": "Remove the sessionpipe ask section instead of writing it.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "remove": {
          "type": "boolean",
          "description": "Remove the sessionpipe ask section instead of writing it."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "files": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "required": [
        "files"
      ]
    }
  },
  {
    "id": "AgentService.Wait",
    "service": "AgentService",
    "method": "Wait",
    "summary": "Block until a remote message arrives for this session, then print it to stdout.",
    "description": "Block until a remote message arrives for this session, then print it to stdout.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "wait",
      "usage": "wait [--session <harness>:<id>]",
      "group": "Agents asking agents",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "daemon_offline"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "session",
        "description": "Explicit `<harness>:<id>` session reference (auto-detected when omitted).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "session": {
          "type": "string",
          "description": "Explicit `<harness>:<id>` session reference (auto-detected when omitted)."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "text": {
          "type": "string"
        }
      }
    }
  },
  {
    "id": "AgentService.Channel",
    "service": "AgentService",
    "method": "Channel",
    "summary": "Run the Claude Code channel bridge (`--channels`) pushing incoming messages into a live session.",
    "description": "Run the Claude Code channel bridge (`--channels`) pushing incoming messages into a live session.",
    "doors": [
      "cli",
      "socket"
    ],
    "daemon": true,
    "cli": {
      "name": "channel",
      "usage": "channel [--session claude-code:<id>] [--name N] (Claude Code runs it as a channel, with --channels)",
      "group": "Agents asking agents",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "daemon_offline"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "session",
        "description": "Explicit `claude-code:<id>` session reference.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "name",
        "description": "Channel name registered with Claude Code.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "session": {
          "type": "string",
          "description": "Explicit `claude-code:<id>` session reference."
        },
        "name": {
          "type": "string",
          "description": "Channel name registered with Claude Code."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        }
      },
      "required": [
        "ok"
      ]
    }
  },
  {
    "id": "TriggerService.Triggers",
    "service": "TriggerService",
    "method": "Triggers",
    "summary": "Whether this computer runs the person's trigger rules; off until they are turned on.",
    "description": "Whether this computer runs the person's trigger rules; off until they are turned on.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "triggers",
      "usage": "triggers on|off|status [--json] (whether this computer runs your trigger rules; off until you turn them on)",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "status": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "status"
      ]
    }
  },
  {
    "id": "TriggerService.On",
    "service": "TriggerService",
    "method": "On",
    "summary": "Let the rules run here by themselves, at this computer's terminal, with a typed yes.",
    "description": "Let the rules run here by themselves, at this computer's terminal, with a typed yes.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "triggers on",
      "usage": "triggers on [--no-service] (at this computer's terminal, with a typed yes: your rules may run here by themselves)",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "refused"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "no_service",
        "description": "Turn triggers on without installing the background service.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "no_service": {
          "type": "boolean",
          "description": "Turn triggers on without installing the background service."
        }
      }
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "enabled": {
          "type": "boolean"
        }
      },
      "required": [
        "enabled"
      ]
    }
  },
  {
    "id": "TriggerService.Off",
    "service": "TriggerService",
    "method": "Off",
    "summary": "Stop every rule: a run that waits is dropped, a running one stopped.",
    "description": "Stop every rule: a run that waits is dropped, a running one stopped.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "triggers off",
      "usage": "triggers off (no rule runs; a run that waits is dropped, a running one stopped)",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "enabled": {
          "type": "boolean"
        }
      },
      "required": [
        "enabled"
      ]
    }
  },
  {
    "id": "TriggerService.Status",
    "service": "TriggerService",
    "method": "Status",
    "summary": "On or off, the rules, the background service, and the level they run at here.",
    "description": "On or off, the rules, the background service, and the level they run at here.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "triggers status",
      "usage": "triggers status [--json] (on or off, the rules, the background service, the level they run at here)",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "status": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "status"
      ]
    }
  },
  {
    "id": "TriggerService.Add",
    "service": "TriggerService",
    "method": "Add",
    "summary": "Add a rule: on a receiver's notice or a clock, it starts or continues a session.",
    "description": "Add a rule: on a receiver's notice or a clock, it starts or continues a session.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "trigger add",
      "usage": "trigger add <name> --on <receiver> --topic <t> [--event <e>] | --every <when> [--when state=<s>] [--when for=<who>] [--when by=<who>] [--subject <pattern>] --start <agent> | --continue <agent>:<id> --folder <dir> [--level read|safe|edits|auto] [--tools mcp__<server>,…] [--cap <n>/day] --words <text> (at this computer's terminal, with a typed yes; a clock is mon 09:00, day 08:30 or 2h)",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "invalid_argument",
      "refused"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "name",
        "description": "The rule's name: lowercase letters, digits, `_` and `-`, at most 40 characters.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "on",
        "description": "The receiver whose notices the rule takes (`--on`); or a clock, `every`.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "topic",
        "description": "The topic of the receiver's notices.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "event",
        "description": "The event the rule takes; any event of the topic when absent.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "every",
        "description": "A clock: `mon 09:00`, `day 08:30` or `2h` (`--every`).",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "when",
        "description": "Conditions on the notice: `state=<s>`, `for=<who>`, `by=<who>`.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "subject",
        "description": "A pattern the notice's subject must match.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "start",
        "description": "The agent a run starts.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "continue",
        "description": "The `<agent>:<id>` session a run continues.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "folder",
        "description": "The folder a run starts in.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "level",
        "description": "The level a run works at: read, safe, edits or auto.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "tools",
        "description": "MCP tools a run may use, `mcp__<server>`.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "cap",
        "description": "The most runs a day, `<n>/day`.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "words",
        "description": "The words the session is given.",
        "required": true,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "The rule's name: lowercase letters, digits, `_` and `-`, at most 40 characters."
        },
        "on": {
          "type": "string",
          "description": "The receiver whose notices the rule takes (`--on`); or a clock, `every`."
        },
        "topic": {
          "type": "string",
          "description": "The topic of the receiver's notices."
        },
        "event": {
          "type": "string",
          "description": "The event the rule takes; any event of the topic when absent."
        },
        "every": {
          "type": "string",
          "description": "A clock: `mon 09:00`, `day 08:30` or `2h` (`--every`)."
        },
        "when": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Conditions on the notice: `state=<s>`, `for=<who>`, `by=<who>`."
        },
        "subject": {
          "type": "string",
          "description": "A pattern the notice's subject must match."
        },
        "start": {
          "type": "string",
          "description": "The agent a run starts."
        },
        "continue": {
          "type": "string",
          "description": "The `<agent>:<id>` session a run continues."
        },
        "folder": {
          "type": "string",
          "description": "The folder a run starts in."
        },
        "level": {
          "type": "string",
          "description": "The level a run works at: read, safe, edits or auto."
        },
        "tools": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "MCP tools a run may use, `mcp__<server>`."
        },
        "cap": {
          "type": "string",
          "description": "The most runs a day, `<n>/day`."
        },
        "words": {
          "type": "string",
          "description": "The words the session is given."
        }
      },
      "required": [
        "name",
        "words"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string"
        }
      },
      "required": [
        "name"
      ]
    }
  },
  {
    "id": "TriggerService.List",
    "service": "TriggerService",
    "method": "List",
    "summary": "Each rule, the level it runs at here, its runs today and what it did.",
    "description": "Each rule, the level it runs at here, its runs today and what it did.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "trigger list",
      "usage": "trigger list [--json] (each rule, the level it runs at here, its runs today and what it did)",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [],
    "mcp": null,
    "fields": [],
    "input_schema": {
      "type": "object",
      "properties": {}
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "list": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "list"
      ]
    }
  },
  {
    "id": "TriggerService.Pause",
    "service": "TriggerService",
    "method": "Pause",
    "summary": "Pause one rule: it runs nothing until it is resumed.",
    "description": "Pause one rule: it runs nothing until it is resumed.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "trigger pause",
      "usage": "trigger pause <name>",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "name",
        "description": "The rule to pause.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "The rule to pause."
        }
      },
      "required": [
        "name"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "paused": {
          "type": "boolean"
        }
      },
      "required": [
        "paused"
      ]
    }
  },
  {
    "id": "TriggerService.Resume",
    "service": "TriggerService",
    "method": "Resume",
    "summary": "Let a paused rule run again, at this computer's terminal, with a typed yes.",
    "description": "Let a paused rule run again, at this computer's terminal, with a typed yes.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "trigger resume",
      "usage": "trigger resume <name> (at this computer's terminal, with a typed yes)",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "not_found",
      "refused"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "name",
        "description": "The rule to let run again.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "The rule to let run again."
        }
      },
      "required": [
        "name"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "paused": {
          "type": "boolean"
        }
      },
      "required": [
        "paused"
      ]
    }
  },
  {
    "id": "TriggerService.Remove",
    "service": "TriggerService",
    "method": "Remove",
    "summary": "Take one rule away, with what it did.",
    "description": "Take one rule away, with what it did.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "trigger remove",
      "usage": "trigger remove <name>",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": false
    },
    "errors": [
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "name",
        "description": "The rule to take away.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "The rule to take away."
        }
      },
      "required": [
        "name"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string"
        }
      },
      "required": [
        "name"
      ]
    }
  },
  {
    "id": "TriggerService.Test",
    "service": "TriggerService",
    "method": "Test",
    "summary": "What a sample notice, or a tick, would run; runs nothing.",
    "description": "What a sample notice, or a tick, would run; runs nothing.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "trigger test",
      "usage": "trigger test <name> [--subject <id>] [--state <s>] [--for <who>] [--by <who>] [--json] (what a sample notice, or a tick, would run; runs nothing)",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "name",
        "description": "The rule to test.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "subject",
        "description": "The sample notice's subject.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "state",
        "description": "The sample notice's state.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "for",
        "description": "Whom the sample notice is for.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      },
      {
        "name": "by",
        "description": "Who the sample notice is by.",
        "required": false,
        "positional": false,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "The rule to test."
        },
        "subject": {
          "type": "string",
          "description": "The sample notice's subject."
        },
        "state": {
          "type": "string",
          "description": "The sample notice's state."
        },
        "for": {
          "type": "string",
          "description": "Whom the sample notice is for."
        },
        "by": {
          "type": "string",
          "description": "Who the sample notice is by."
        }
      },
      "required": [
        "name"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "answer": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "answer"
      ]
    }
  },
  {
    "id": "TriggerService.Line",
    "service": "TriggerService",
    "method": "Line",
    "summary": "The one `trigger add` command that makes the rule again, alone on stdout; changes nothing.",
    "description": "The one `trigger add` command that makes the rule again, alone on stdout; changes nothing.",
    "doors": [
      "cli"
    ],
    "daemon": false,
    "cli": {
      "name": "trigger line",
      "usage": "trigger line <name> [--json] (the one trigger add command that makes the rule again, alone on its output; changes nothing)",
      "group": "Your rules",
      "replaces": [],
      "internal": false,
      "supports_json": true
    },
    "errors": [
      "not_found"
    ],
    "mcp": null,
    "fields": [
      {
        "name": "name",
        "description": "The rule to print as the command that makes it again.",
        "required": true,
        "positional": true,
        "flag": null,
        "secret": false,
        "cli_only": false
      }
    ],
    "input_schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "The rule to print as the command that makes it again."
        }
      },
      "required": [
        "name"
      ]
    },
    "output_schema": {
      "type": "object",
      "properties": {
        "line": {
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {}
        }
      },
      "required": [
        "line"
      ]
    }
  }
];

export const DOOR_PARENTS: Readonly<Record<string, string>> = {
  "sink": "sink add|list|remove|test|exclude (use --help after a subcommand for its options)",
  "control": "control pair|mode|status|keys|off|run (use --help after a subcommand for its options)",
  "trigger": "trigger add|list|pause|resume|remove|test|line (use --help after a subcommand for its options)"
};
