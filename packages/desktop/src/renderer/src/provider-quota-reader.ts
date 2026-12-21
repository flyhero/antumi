import { EXTERNAL_QUOTA_ARG_MAX, EXTERNAL_QUOTA_ARGS_MAX, EXTERNAL_QUOTA_COMMAND_MAX } from '@antumi/protocol'

// Arguments are one per line in the form, kept as an argv array: no shell quoting or splitting.
export function parseQuotaReaderArgs(text: string): string[] {
  return text.split(/\r\n|\n|\r/).filter((line) => line.length > 0)
}

export function formatQuotaReaderArgs(args: readonly string[]): string {
  return args.join('\n')
}

export function quotaReaderProblems(command: string, argsText: string): { command: boolean; args: boolean } {
  const args = parseQuotaReaderArgs(argsText)
  return {
    command: command.trim().length === 0 || command.trim().length > EXTERNAL_QUOTA_COMMAND_MAX || command.includes('\0'),
    args: args.length > EXTERNAL_QUOTA_ARGS_MAX || args.some((arg) => arg.length > EXTERNAL_QUOTA_ARG_MAX || arg.includes('\0'))
  }
}
