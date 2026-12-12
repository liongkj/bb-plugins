export const HOST_ERROR_CODES = ['not_found', 'not_directory', 'outside_root', 'no_state', 'agent_not_found', 'agent_ambiguous', 'invalid_path'] as const;
export type HostErrorCode = (typeof HOST_ERROR_CODES)[number];

// The RPC transport only carries its own refusal codes, so the host code travels as a message prefix.
export const HOST_ERROR_TAG = /^think:([a-z_]+): /;
