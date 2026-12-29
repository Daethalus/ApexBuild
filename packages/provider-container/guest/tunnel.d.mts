import type { Socket } from "node:net";

export type Tunnel = { open(socket: Socket): void; receive(text: string): void; close(): void };
export function createTunnel(output: NodeJS.WritableStream, accept?: () => Socket): Tunnel;
