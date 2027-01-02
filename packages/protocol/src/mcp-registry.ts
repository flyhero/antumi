import { z } from 'zod'
import { McpServerName } from './mcp'

// Servers found in the official MCP Registry, as core read them into something Antumi can run.
// Nothing here is saved: adding one fills the server form, which the user checks and saves.

// A header or environment variable an entry asks for. value is what the publisher fixes it to;
// placeholder is only shown. prefix goes before what the user types (`Bearer `).
export const McpRegistryInput = z.object({
  key: z.string(),
  description: z.string().nullable(),
  secret: z.boolean(),
  required: z.boolean(),
  value: z.string().nullable(),
  placeholder: z.string().nullable(),
  prefix: z.string().nullable()
})
export type McpRegistryInput = z.infer<typeof McpRegistryInput>

export const McpRegistryEntry = z.object({
  // The registry's name, such as com.notion/mcp.
  id: z.string(),
  title: z.string(),
  suggestedName: McpServerName,
  // Who the registry checked the name belongs to: a domain, or github.com/<owner>.
  publisher: z.string(),
  // On Antumi's own list as the service's own server. Any other was reviewed by nobody.
  official: z.boolean(),
  description: z.string(),
  // Antumi's own line on a listed server, for a Chinese interface; the registry's are in English.
  descriptionZh: z.string().nullable(),
  version: z.string(),
  link: z.string().nullable(),
  // A listed server's category; a client shows one it does not know under no filter.
  category: z.string().nullable(),
  // What runs it: a remote address, or the program the computer needs.
  runtime: z.enum(['remote', 'npx', 'uvx', 'docker']),
  // The package a command runs, without its version, to tell a server already added.
  package: z.string().nullable(),
  transport: z.discriminatedUnion('type', [
    z.object({ type: z.literal('stdio'), command: z.string(), args: z.array(z.string()) }),
    z.object({ type: z.literal('http'), url: z.string() })
  ]),
  inputs: z.array(McpRegistryInput)
})
export type McpRegistryEntry = z.infer<typeof McpRegistryEntry>

// incomplete: some servers could not be read just now, so they are missing or from an earlier day.
export const McpRegistryCatalog = z.object({ entries: z.array(McpRegistryEntry), incomplete: z.boolean() })
export type McpRegistryCatalog = z.infer<typeof McpRegistryCatalog>

// unsupported: how many of the registry's answers on this page Antumi cannot run.
export const McpRegistrySearch = z.object({ entries: z.array(McpRegistryEntry), unsupported: z.number().int(), nextCursor: z.string().nullable() })
export type McpRegistrySearch = z.infer<typeof McpRegistrySearch>
