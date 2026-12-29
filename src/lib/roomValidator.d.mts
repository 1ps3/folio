import type { Room } from './roomSchema';
export const ROOM_LIMIT: number;
export const jackets: ReadonlySet<string>;
export function safeCover(url: string): boolean;
export function validateRoom(value: unknown): value is Room;
export function parseRoom(text: string): Room;
