// Added to every agent's instructions while the `agentOffload` setting is on.
// Kept short because every thread carries it; the recipe is in the skill.
export const OFFLOAD_INSTRUCTIONS = `Commands you run use the CPU and memory of this thread's machine. Before heavy work (a full build, a full test suite, compiling a toolchain, a large install), or when the user asks to use another machine, read the \`machine-balance\` skill and follow its "Offload heavy work" section: it picks the machine with the most room and runs the work there in a child thread. The user has turned this on in Machine Balance's settings, so you may start that child thread without asking.

Do not run heavy work on another bb machine over \`ssh\`: bb cannot count it or limit its memory. Use \`ssh\` there only for quick checks. If this thread was itself started to run offloaded work, run it here and do not offload it again.`;
