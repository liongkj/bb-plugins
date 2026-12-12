import { useAgentChat } from "@cloudflare/think/react";

export function Chat() {
	const chat = useAgentChat({ agent: "Chat" });
	return chat.messages.length;
}
