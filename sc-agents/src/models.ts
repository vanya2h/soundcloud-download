import { z } from 'zod';

// Loose schemas: validate the fields agents rely on, keep everything else.

const num = z.number().nullable().optional();
const str = z.string().nullable().optional();

export const User = z.looseObject({
  urn: z.string(),
  id: z.number().optional(),
  username: z.string(),
  permalink: str,
  permalink_url: str,
  full_name: str,
  city: str,
  country: str,
  description: str,
  avatar_url: str,
  followers_count: num,
  followings_count: num,
  track_count: num,
  playlist_count: num,
  public_favorites_count: num,
  reposts_count: num,
  plan: str,
});
export type User = z.infer<typeof User>;

export const Track = z.looseObject({
  urn: z.string(),
  id: z.number().optional(),
  title: z.string(),
  permalink_url: str,
  created_at: str,
  duration: num,
  genre: str,
  sharing: str,
  access: str,
  playback_count: num,
  favoritings_count: num,
  likes_count: num,
  reposts_count: num,
  comment_count: num,
  user: z.looseObject({ urn: z.string(), username: z.string() }).optional(),
});
export type Track = z.infer<typeof Track>;

export const Playlist = z.looseObject({
  urn: z.string(),
  id: z.number().optional(),
  title: z.string(),
  permalink_url: str,
  track_count: num,
  likes_count: num,
  reposts_count: num,
  created_at: str,
  user: z.looseObject({ urn: z.string(), username: z.string() }).optional(),
});
export type Playlist = z.infer<typeof Playlist>;

export const Comment = z.looseObject({
  urn: z.string().optional(),
  id: z.number().optional(),
  body: z.string(),
  created_at: str,
  timestamp: z.union([z.number(), z.string()]).nullable().optional(),
  user: z.looseObject({ urn: z.string(), username: z.string() }).optional(),
});
export type Comment = z.infer<typeof Comment>;

/** Compact track view with the engagement counts agents usually want. */
export function trackStats(t: Track) {
  return {
    urn: t.urn,
    title: t.title,
    url: t.permalink_url ?? null,
    created_at: t.created_at ?? null,
    sharing: t.sharing ?? null,
    plays: t.playback_count ?? null,
    likes: t.favoritings_count ?? t.likes_count ?? null,
    reposts: t.reposts_count ?? null,
    comments: t.comment_count ?? null,
  };
}

export function userSummary(u: User) {
  return {
    urn: u.urn,
    username: u.username,
    full_name: u.full_name ?? null,
    url: u.permalink_url ?? null,
    followers: u.followers_count ?? null,
    followings: u.followings_count ?? null,
    tracks: u.track_count ?? null,
    city: u.city ?? null,
    country: u.country ?? null,
  };
}
