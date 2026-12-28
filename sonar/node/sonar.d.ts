// Sonar SDK for Node.js, 0.2.1: the types of sonar.js.
import { EventEmitter } from 'events';

export type Button = 'playpause' | 'next' | 'previous' | 'shuffle' | 'repeat';

/** What plays. Times are in milliseconds. */
export interface Media {
  /** false while it's paused. */
  playing: boolean;
  title: string;
  /** Empty when the player doesn't say. */
  artist: string;
  /** Empty when the player doesn't say. */
  album: string;
  /** The player's id, as skip takes it, such as "Spotify.exe". */
  app: string;
  /** The player's name to show, such as "Spotify". */
  appName: string;
  /** Where the song was when this came. Sonar.position has it now. */
  position: number;
  /** 0 when the player doesn't say, as for a live stream. */
  duration: number;
  /** How fast it plays: 1 as recorded, 1.5 for a video sped up. */
  rate: number;
  shuffle: boolean;
  repeat: 'none' | 'track' | 'list';
  /** Which buttons the player has right now. */
  can: Record<Button, boolean>;
}

/** A song's cover. type and picture are null when it has none. */
export interface Art {
  title: string;
  artist: string;
  /** Such as "image/jpeg". */
  type: string | null;
  /** The picture file as the player gave it. */
  picture: Buffer | null;
}

export interface Options {
  /** The players to pass over, by their app. */
  skip?: string[];
  /** Whether to read covers (yes). */
  art?: boolean;
  /** Where sonar-cli is, when it isn't beside sonar.js. */
  path?: string;
}

export interface Events {
  /** Another song, play or pause, a seek, a button that came or went. null: nothing plays any more. */
  media: [media: Media | null];
  /** The cover of the song that plays, a moment after the song. */
  art: [art: Art];
  /** It ended by itself: the players can't be listened to. */
  end: [error: Error | null];
}

/** Listens to this computer's media players. */
export class Sonar extends EventEmitter {
  constructor(options?: Options);
  /** What plays, or null. */
  readonly media: Media | null;
  /** Where the song is right now: it moves on by itself between events. null when nothing plays. */
  readonly position: number | null;
  /** Starts listening. Your program stays open until stop(). */
  start(): this;
  /** Stops listening. start() begins anew. */
  stop(): void;
  /** Presses a button of the player that's shown. Resolves to whether the player took it. */
  press(button: Button): Promise<boolean>;
  /** The players to pass over from now on, by their app, in place of the ones before. */
  skip(apps: string[]): void;
  on<E extends keyof Events>(event: E, listener: (...args: Events[E]) => void): this;
  once<E extends keyof Events>(event: E, listener: (...args: Events[E]) => void): this;
  off<E extends keyof Events>(event: E, listener: (...args: Events[E]) => void): this;
}

export const VERSION: string;
export const BUTTONS: Button[];
/** Where sonar-cli is, or null when it isn't found or this system has none. */
export function findProgram(): string | null;
