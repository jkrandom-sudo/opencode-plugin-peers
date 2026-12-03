/**
 * The OpenCode V2 plugin entrypoint.
 *
 * The V1 factory (`PeersPlugin` below, in index.ts) returns a hooks object;
 * V2 wants a default export with `{ id, setup(ctx) }` where `setup` registers
 * tools, commands, hooks and subscriptions through the plugin context. This
 * module ports the V1 registration surface onto V2 while reusing every line
 * of the machinery (registry, listener, spool, delivery, outbox, sender).
 *
 * The adapter strategy: V2's context IS an OpenCode client, so we present the
 * V1-shaped `client` the machinery already uses (`session.list/get/children/
 * status/message`, `session.promptAsync`) backed by the V2 context. Where V2
 * has no equivalent endpoint (a live status snapshot, child listing), the
 * adapter degrades gracefully: busy state is discovered from the event
 * stream, and V2's native queue delivery makes injection while busy a
 * property of `ctx.session.prompt` itself.
 *
 * Peer-turn provenance (peerPermissions) is simpler in V2: the adapter's
 * promptAsync records every injected message id, and the permissions module
 * short-circuits its verdict on that set — no message-shape walking.
 */

import { PeersPlugin } from "./index.js"
import type { Hooks, PluginModule } from "@opencode-ai/plugin"
import type { ToolDefinition } from "@opencode-ai/plugin/tool"
import { handlePeersCommand } from "./commands.js"
import { errorMessage } from "./feedback.js"
import { peerTurnOverride } from "./permissions.js"

/** Any V2 plugin context (the package types target V1; V2 arrives at runtime). */
type V2Ctx = {
  location: { directory: string; project?: { id?: string } }
  options?: Record<string, unknown>
  tool: { transform: (cb: (editor: any) => void) => Promise<unknown> }
  command: { transform: (cb: (editor: any) => void) => Promise<unknown> }
  session: {
    list: (input: Record<string, unknown>) => Promise<unknown>
    get: (input: Record<string, unknown>) => Promise<unknown>
    context: (input: Record<string, unknown>) => Promise<unknown>
    prompt: (input: Record<string, unknown>) => Promise<unknown>
  }
  event: {
    subscribe: (options?: { types?: string[]; signal?: AbortSignal }) => AsyncIterable<Record<string, unknown>>
  }
  storage?: Record<string, unknown>
}

/** Message ids this instance injected (peer-turn provenance). */
const injectedMessages = new Set<string>()

/** Map a V2 SessionInfo onto the V1 OpenCodeSession shape the runtime reads. */
function toV1Session(info: Record<string, unknown>): Record<string, unknown> {
  const time = (info.time as Record<string, unknown>) ?? {}
  return {
    id: info.id,
    parentID: (info.parentID as string | undefined) ?? null,
    directory: (info.directory as string | undefined) ?? "",
    title: (info.title as string | undefined) ?? null,
    time: {
      created: Number(time.created ?? info.time_created ?? 0),
      updated: Number(time.updated ?? info.time_updated ?? 0),
    },
  }
}

async function listSessions(ctx: V2Ctx, directory: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = []
  let cursor: string | undefined = undefined
  // Page until exhausted; the cursor remembers the filters.
  for (let page = 0; page < 20; page += 1) {
    const input: Record<string, unknown> = { directory, limit: 100 }
    if (cursor) input.cursor = cursor
    const response = (await ctx.session.list(input)) as {
      sessions?: Record<string, unknown>[]
      cursor?: { next?: string }
    }
    for (const s of response?.sessions ?? []) out.push(toV1Session(s))
    cursor = response?.cursor?.next
    if (!cursor) break
  }
  return out
}

/**
 * The V1-shaped client the machinery (session-runtime, delivery,
 * permissions) already calls, backed by the V2 context.
 */
function createV1Client(ctx: V2Ctx, directory: () => string) {
  return {
    app: {},
    session: {
      async list(args: { query?: { directory?: string } }) {
        const sessions = await listSessions(ctx, args.query?.directory ?? directory())
        return { data: sessions }
      },
      async get(args: { path: { id: string }; query?: { directory?: string } }) {
        try {
          const info = await ctx.session.get({ sessionID: args.path.id })
          return { data: toV1Session((info ?? {}) as Record<string, unknown>) }
        } catch {
          return { data: undefined }
        }
      },
      async children(args: { path: { id: string }; query?: { directory?: string } }) {
        const sessions = await listSessions(ctx, args.query?.directory ?? directory())
        return { data: sessions.filter((s) => s.parentID === args.path.id) }
      },
      /** V2 has no status snapshot; busy state arrives via events. */
      async status(_args: { query?: { directory?: string } }) {
        return { data: {} }
      },
      async message(args: { path: { id: string; messageID: string } }) {
        try {
          const messages = (await ctx.session.context({ sessionID: args.path.id })) as Record<
            string,
            unknown
          >[]
          const found = messages.find((m) => m.id === args.path.messageID) ?? null
          return { data: found }
        } catch {
          return { data: undefined }
        }
      },
      /**
       * The injection primitive: V1 used promptAsync with a synthetic part
       * carrying peer metadata; V2 prompts are plain text with queue
       * delivery, and provenance rides `injectedMessages`.
       */
      async promptAsync(args: {
        path: { id: string }
        body: { messageID?: string; parts: Array<{ text?: string }> }
        query?: { directory?: string }
      }) {
        const text = args.body.parts.map((p) => p.text ?? "").join("\n")
        const admitted = (await ctx.session.prompt({
          sessionID: args.path.id,
          text,
          delivery: "queue",
        })) as { id?: string }
        if (admitted?.id) {
          injectedMessages.add(admitted.id)
          if (injectedMessages.size > 500) {
            const oldest = injectedMessages.values().next().value
            if (oldest !== undefined) injectedMessages.delete(oldest)
          }
        }
        return { data: admitted }
      },
    },
  }
}

/** Forward V2's flat typed events as the V1 `{type, properties}` shape. */
function toV1Event(event: Record<string, unknown>): { type?: string; properties?: Record<string, unknown> } {
  const { type, ...rest } = event
  return { type: type as string | undefined, properties: rest }
}

/** The V1 tool schemas, hand-written as JSON Schema for V2 editor.add. */
const TOOL_SCHEMAS: Record<string, Record<string, unknown>> = {
  peer_message_status: {
    type: "object",
    properties: { message_id: { type: "string", description: "Message ID returned by send_message" } },
    required: ["message_id"],
    additionalProperties: false,
  },
  list_agents: {
    type: "object",
    properties: {
      include_offline: {
        type: "boolean",
        description: "Also list stale/offline registry entries (default false)",
      },
    },
    additionalProperties: false,
  },
  send_message: {
    type: "object",
    properties: {
      to: { type: "string", description: "Peer name or instanceId (see list_agents)" },
      message: { type: "string", description: "Plain-text message body" },
    },
    required: ["to", "message"],
    additionalProperties: false,
  },
}

async function setup(ctx: V2Ctx): Promise<() => void> {
  const directory = ctx.location.directory
  const client = createV1Client(ctx, () => directory)
  // The injected-message provenance feeds the permissions module.
  peerTurnOverride.isInjected = (messageID) => injectedMessages.has(messageID)

  // Reuse the V1 factory against the adapted client.
  const hooks = (await PeersPlugin(
    {
      client,
      directory,
      serverUrl: "",
    } as never,
    ctx.options,
  )) as Hooks

  // The command names the V1 handler intercepted.
  const commandNames = new Set(["peers", "list-agents", "peers-name", "peers-inbox", "peers-outbox"])

  // Tools: the V1 definitions (zod → JSON Schema by hand; three tools).
  const noteActivity = (hooks as unknown as {
    __peersNoteActivity?: (sessionID: string) => Promise<void>
  }).__peersNoteActivity
  const v1Tools = (hooks.tool ?? {}) as Record<string, ToolDefinition>
  await ctx.tool.transform((editor: unknown) => {
    const e = editor as {
      namespace: (n: { name: string; description: string }) => void
      add: (t: Record<string, unknown>) => void
    }
    e.namespace({ name: "peers", description: "Same-host cross-session messaging" })
    for (const [name, def] of Object.entries(v1Tools)) {
      const schema = TOOL_SCHEMAS[name]
      if (!schema) continue
      e.add({
        name,
        description: def.description,
        input: schema,
        options: { namespace: "peers", codemode: true },
        execute: async (input: Record<string, unknown>, context: { sessionID?: string }) => {
          // The tool call itself proves this session is live: publish it.
          if (context?.sessionID) void noteActivity?.(context.sessionID)
          // Map the camelCase JSON-schema keys onto the V1 snake_case args.
          const args: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(input)) {
            args[k === "messageId" ? "message_id" : k === "includeOffline" ? "include_offline" : k] = v
          }
          const result = await (def as { execute: (a: Record<string, unknown>, c: unknown) => Promise<string> }).execute(args, {
            sessionID: context.sessionID,
          })
          return { content: result }
        },
      })
    }
  })

  // Commands: V1 hijacked command.execute.before; V2 executes natively.
  const commandDeps = (hooks as unknown as {
    __peersCommandDeps?: (sessionID: string) => unknown
  }).__peersCommandDeps
  await ctx.command.transform((editor: unknown) => {
    const e = editor as { add: (c: Record<string, unknown>) => void }
    for (const name of commandNames) {
      e.add({
        name,
        description:
          name === "peers" || name === "list-agents"
            ? "List same-machine opencode peers (cross-session messaging)"
            : name === "peers-name"
              ? "Show or set this instance's peer name"
              : name === "peers-inbox"
                ? "Review held peer messages: /peers-inbox [accept <n|all> | drop <n|all>]"
                : "Show transport receipts and final ACK outcomes for messages sent by this session",
        execute: async ({ sessionID, prompt }: { sessionID: string; prompt: Record<string, unknown> }) => {
          let text: string
          const deps = commandDeps?.(sessionID)
          if (deps) {
            try {
              const result = await handlePeersCommand(
                deps as never,
                name,
                String((prompt as { text?: string }).text ?? ""),
              )
              text = (result as { message?: string }).message ?? "✅ Done."
            } catch (err) {
              text = `❌ /${name} failed: ${errorMessage(err)}`
            }
          } else {
            text = "The peers command machinery is unavailable for this session."
          }
          await ctx.session.prompt({ ...prompt, sessionID, text, delivery: "queue" })
        },
      })
    }
  })

  // Events: forward the V2 stream to the V1 handlers (runtime + permissions).
  const controller = new AbortController()
  const forward = async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        const v1 = toV1Event(event)
        await (hooks as unknown as { event?: (e: unknown) => Promise<void> }).event?.({
          event: v1,
        })
      }
    } catch {
      /* aborted */
    }
  }
  void forward()

  // Prompt admission ≈ the V1 chat.message activity hook.
  await (ctx as unknown as {
    session: {
      hook: (kind: string, cb: (event: unknown) => Promise<void>) => Promise<unknown>
    }
  }).session.hook("prompt", (event: unknown) => {
    const sessionID = (event as { sessionID?: string } | undefined)?.sessionID
    if (sessionID) {
      void (hooks as unknown as { "chat.message"?: (i: { sessionID: string }) => Promise<void> })[
        "chat.message"
      ]?.({ sessionID })
    }
    return Promise.resolve()
  })

  // Cleanup: dispose the V1 machinery and stop the event forwarder.
  return () => {
    controller.abort()
    void hooks.dispose?.()
  }
}

export { setup }
