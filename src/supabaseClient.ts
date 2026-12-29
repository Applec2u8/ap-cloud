import { createClient } from '@supabase/supabase-js';

export const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string;
const supabaseKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;

export const supabase = createClient(supabaseUrl, supabaseKey);

export type RepoType = 'project' | 'sync';

export interface UserProfile {
  id: string;
  username?: string | null;
  email: string | null;
  display_name: string | null;
  avatar_url?: string | null;
  role: 'admin' | 'user';
  created_at: string;
  updated_at: string;
}

export interface PublicProfile {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url?: string | null;
  created_at: string;
}

export interface Repository {
  id: string;
  owner_id?: string | null;
  name: string;
  description: string | null;
  visibility: 'public' | 'private';
  default_branch: string;
  repo_type: RepoType;
  app_sync_enabled?: boolean;
  drive_folder_id?: string | null;
  mega_folder_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Release {
  id: string;
  owner_id?: string | null;
  app_name: string;
  version: string;
  filename: string;
  size: number;
  public_url: string;
  release_notes: string | null;
  is_public: boolean;
  is_latest: boolean;
  storage_provider?: 'supabase' | 'google_drive' | 'mega' | null;
  drive_file_id?: string | null;
  mega_node_id?: string | null;
  created_at: string;
  /** FK to repositories.id — null for legacy releases not bound to a repo */
  repository_id: string | null;
}

export interface LinkAlias {
  id: string;
  repository_id: string;
  slug: string;
  target_url: string;
  description: string | null;
  drive_file_id?: string | null;
  mega_node_id?: string | null;
  created_at: string;
  updated_at: string;
}

export type RepoCommitLinkType = 'download' | 'upload';

export interface RepoCommitLink {
  id: string;
  repository_id: string;
  link_type: RepoCommitLinkType;
  token: string;
  is_active: boolean;
  description: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

