// SPDX-License-Identifier: Apache-2.0
// GENERATED from proto/sessionpipe/v1/local.proto by tools/doors; do not edit. `npm run schemas` rewrites it.
// JSON Schemas for the daemon's local socket requests and replies.
import type { JsonSchema } from "./schemas.js";

export const LOCAL_REQUEST_SCHEMA: JsonSchema = {
  "oneOf": [
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "wait"
        },
        "session": {
          "type": "string"
        },
        "pid": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        },
        "channel": {
          "type": "boolean"
        }
      },
      "required": [
        "op",
        "session"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "stop"
        },
        "session": {
          "type": "string"
        },
        "active": {
          "type": "boolean"
        },
        "mode": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "session",
        "active"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "notes"
        },
        "session": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "session"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "permission"
        },
        "session": {
          "type": "string"
        },
        "attention": {
          "type": "string"
        },
        "tool": {
          "type": "string"
        },
        "agent": {
          "type": "string"
        },
        "at": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "op",
        "session",
        "attention"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "event"
        },
        "session": {
          "type": "string"
        },
        "event": {
          "type": "string"
        },
        "transcript": {
          "type": "string"
        },
        "cwd": {
          "type": "string"
        },
        "mode": {
          "type": "string"
        },
        "agent": {
          "type": "string"
        },
        "call": {
          "type": "string"
        },
        "at": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        },
        "background": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "op",
        "session",
        "event"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "status"
        }
      },
      "required": [
        "op"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "restart"
        }
      },
      "required": [
        "op"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "quiesce"
        }
      },
      "required": [
        "op"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "health"
        }
      },
      "required": [
        "op"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "pool"
        },
        "action": {
          "type": "string",
          "enum": [
            "status",
            "on",
            "off",
            "enable",
            "disable",
            "remove",
            "order",
            "refresh",
            "login.begin",
            "login.complete",
            "import"
          ]
        },
        "account": {
          "type": "string"
        },
        "order": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "code": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "action"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "ask"
        },
        "from": {
          "type": "string"
        },
        "harness": {
          "type": "string"
        },
        "session": {
          "type": "string"
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 20000
        },
        "cwd": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1024
        },
        "chain": {
          "maxItems": 8,
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "permission": {
          "type": "string",
          "enum": [
            "read",
            "safe"
          ]
        },
        "model": {
          "type": "string",
          "maxLength": 128
        },
        "pid": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "op",
        "harness",
        "text",
        "cwd",
        "chain"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "trigger"
        },
        "action": {
          "type": "string",
          "const": "resume"
        },
        "name": {
          "type": "string",
          "pattern": "^[a-z0-9][a-z0-9_-]{0,39}$"
        }
      },
      "required": [
        "op",
        "action",
        "name"
      ]
    }
  ]
};

export const LOCAL_REPLY_SCHEMA: JsonSchema = {
  "oneOf": [
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "message"
        },
        "text": {
          "type": "string"
        },
        "id": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "text",
        "id"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "block"
        },
        "reason": {
          "type": "string"
        },
        "id": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "reason",
        "id"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "decision"
        },
        "behavior": {
          "type": "string",
          "enum": [
            "allow",
            "deny"
          ]
        },
        "message": {
          "type": "string"
        },
        "id": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "behavior",
        "id"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "none"
        }
      },
      "required": [
        "op"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "notes"
        },
        "text": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "text"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "replaced"
        }
      },
      "required": [
        "op"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "ok"
        }
      },
      "required": [
        "op"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "status"
        },
        "status": {}
      },
      "required": [
        "op",
        "status"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "health"
        },
        "health": {
          "type": "object",
          "properties": {
            "accounts": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "dir": {
                    "type": "string"
                  },
                  "signed_in": {
                    "anyOf": [
                      {
                        "type": "boolean"
                      },
                      {
                        "type": "null"
                      }
                    ]
                  }
                },
                "required": [
                  "dir",
                  "signed_in"
                ]
              }
            },
            "copy": {
              "type": "object",
              "properties": {
                "cli": {
                  "type": "string"
                },
                "via": {
                  "anyOf": [
                    {
                      "type": "string",
                      "enum": [
                        "launchd",
                        "systemd",
                        "supervisor",
                        "schtasks"
                      ]
                    },
                    {
                      "type": "null"
                    }
                  ]
                }
              },
              "required": [
                "cli",
                "via"
              ]
            }
          },
          "required": [
            "accounts"
          ]
        }
      },
      "required": [
        "op",
        "health"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "pool"
        },
        "outcome": {
          "type": "string",
          "enum": [
            "delivered",
            "refused",
            "failed",
            "unsupported"
          ]
        },
        "code": {
          "type": "string"
        },
        "detail": {
          "type": "string"
        },
        "status": {},
        "imported": {}
      },
      "required": [
        "op",
        "outcome",
        "detail"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "asked"
        },
        "ask_id": {
          "type": "string"
        },
        "session": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "ask_id"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "progress"
        },
        "text": {
          "type": "string"
        },
        "seq": {
          "type": "integer",
          "minimum": -9007199254740991,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "op",
        "text",
        "seq"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "answer"
        },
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
        "op",
        "ask_id",
        "session",
        "text",
        "ms"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "refused"
        },
        "code": {
          "type": "string"
        },
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "code",
        "detail"
      ]
    },
    {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "const": "failed"
        },
        "detail": {
          "type": "string"
        }
      },
      "required": [
        "op",
        "detail"
      ]
    }
  ]
};
