/**
 * Core type definitions for X Bookmarks
 */

// ============================================================
// Database Types (matches Supabase schema)
// ============================================================

export interface Profile {
  id: string;
  x_username: string | null;
  x_user_id: string;
  x_name: string | null;
  x_avatar_url: string | null;
  x_access_token_encrypted: string | null;
  x_refresh_token_encrypted: string | null;
  x_token_expires_at: string | null;
  last_sync_at: string | null;
  last_sync_cursor: string | null;
  /** Pagination token for resuming an interrupted backfill; null when idle. */
  sync_resume_token: string | null;
  /** When the resume token was issued — stale cursors are discarded, not retried. */
  sync_resume_token_at: string | null;
  /** User has bookmarks older than X's API can reach — Deep Import applies. */
  api_depth_limit_hit: boolean;
  /**
   * Which variant of the /bookmarks import banner this user closed, if any.
   * Only honored for paid tiers — Free's cap banner is the standing upsell.
   */
  import_notice_dismissed: 'plan_cap' | 'deep_import' | null;
  last_auto_sync_at: string | null;
  bookmarks_count: number;
  created_at: string;
  updated_at: string;
}

export interface Bookmark {
  id: string;
  user_id: string;
  tweet_id: string;
  author_id: string;
  author_username: string;
  author_name: string | null;
  author_avatar_url: string | null;
  content: string;
  tweet_url: string;
  tweet_created_at: string | null;
  bookmarked_at: string | null;
  imported_at: string;
  likes_count: number;
  retweets_count: number;
  replies_count: number;
  quotes_count: number;
  has_media: boolean;
  media_type: string | null;
  media_urls: MediaUrl[] | null;
  urls: TweetUrl[] | null;
  conversation_id: string | null;
  in_reply_to_user_id: string | null;
  is_thread_start: boolean;
  thread_position: number | null;
  // `embedding` / `embedding_generated_at` exist in the table but are
  // deliberately absent here: queries select BOOKMARK_COLUMNS, which omits
  // them, so typing them as present would be a lie. They are retrieval
  // internals — see src/lib/bookmark-columns.ts.
  category: string | null;
  tags: string[] | null;
  summary: string | null;
  is_read: boolean;
  is_starred: boolean;
  read_time_minutes: number | null;
  is_archived: boolean;
  user_notes: string | null;
  user_category_id: string | null;
  subcategory: string | null;
  user_subcategory_id: string | null;
}

export interface Category {
  id: string;
  user_id: string;
  name: string;
  color: string;
  icon: string | null;
  is_auto: boolean;
  parent_id: string | null;
  created_at: string;
}

export interface CategoryTree extends Category {
  bookmark_count: number;
  children: CategoryTree[];
}

export interface SyncJob {
  id: string;
  user_id: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  job_type: 'bookmarks_sync' | 'embedding_generation';
  started_at: string | null;
  completed_at: string | null;
  items_processed: number;
  items_total: number | null;
  error_message: string | null;
  created_at: string;
}

// ============================================================
// X API Types
// ============================================================

export interface XUser {
  id: string;
  username: string;
  name: string;
  profile_image_url?: string;
}

export interface XTweet {
  id: string;
  text: string;
  author_id: string;
  created_at?: string;
  public_metrics?: {
    like_count: number;
    retweet_count: number;
    reply_count: number;
    quote_count: number;
  };
  attachments?: {
    media_keys?: string[];
  };
  entities?: {
    urls?: Array<{
      url: string;
      expanded_url: string;
      display_url: string;
      title?: string;
      description?: string;
      images?: Array<{ url: string; width: number; height: number }>;
      unwound_url?: string;
    }>;
  };
  conversation_id?: string;
  in_reply_to_user_id?: string;
  article?: {
    title?: string;
    preview_text?: string;
    cover_media?: string;
  };
  note_tweet?: {
    text: string;
    entities?: {
      urls?: Array<{
        url: string;
        expanded_url: string;
        display_url: string;
        title?: string;
        description?: string;
        images?: Array<{ url: string; width: number; height: number }>;
        unwound_url?: string;
      }>;
    };
  };
}

export interface XMedia {
  media_key: string;
  type: 'photo' | 'video' | 'animated_gif';
  url?: string;
  preview_image_url?: string;
}

export interface XBookmarksResponse {
  data?: XTweet[];
  includes?: {
    users?: XUser[];
    media?: XMedia[];
  };
  meta?: {
    result_count: number;
    next_token?: string;
  };
}

export interface XTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope: string;
}

// ============================================================
// API Types
// ============================================================

export interface MediaUrl {
  type: 'photo' | 'video' | 'animated_gif';
  url: string;
  preview_url?: string;
}

export interface TweetUrl {
  url: string;
  expanded_url: string;
  display_url: string;
  title?: string;
  description?: string;
  image?: string;
}

export interface BookmarkFilters {
  author?: string;
  category?: string;
  ai_category?: string;
  subcategory?: string;
  tag?: string;
  /** Entity id — resolved through the `bookmark_entities` join table. */
  entity?: string;
  is_read?: boolean;
  is_unread?: boolean;
  is_starred?: boolean;
  date_from?: string;
  date_to?: string;
  search?: string;
  read_time_min?: number;
  read_time_max?: number;
}

export interface BookmarkSort {
  field: 'tweet_created_at' | 'imported_at' | 'bookmarked_at' | 'likes_count' | 'author_username';
  direction: 'asc' | 'desc';
}

export interface PaginationParams {
  page: number;
  per_page: number;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  per_page: number;
  total_pages: number;
}

export interface SearchResult {
  bookmark: Bookmark;
  similarity: number;
}

export interface SyncStatus {
  job_id: string;
  status: SyncJob['status'];
  items_processed: number;
  items_total: number | null;
  error_message: string | null;
}

export interface InsightsOverview {
  total_bookmarks: number;
  read_count: number;
  unread_count: number;
  starred_count: number;
  categories_count: number;
  authors_count: number;
  oldest_bookmark: string | null;
  newest_bookmark: string | null;
}

export interface AuthorInsight {
  username: string;
  name: string | null;
  avatar_url: string | null;
  bookmark_count: number;
}

export interface TopicInsight {
  category: string;
  count: number;
  percentage: number;
}

// ============================================================
// Category Brief Types
// ============================================================

export interface CategoryBrief {
  id: string;
  category_id: string;
  user_id: string;
  content: BriefContent;
  bookmark_count_at_generation: number;
  bookmark_ids: string[];
  model: string;
  tokens_used: number | null;
  generated_at: string;
  created_at: string;
}

export interface BriefContent {
  /** The single biggest insight hiding in this collection */
  synthesis: string;

  /** Deep ideas synthesized across multiple tweets */
  keyIdeas: {
    claim: string;
    evidence: string;
    whyItMatters: string;
    tweetIds: string[];
  }[];

  /** Disagreements and contradictions across tweets */
  tensions: {
    title: string;
    sideA: string;
    sideB: string;
    resolution: string;
  }[];

  /** Transferable thinking frameworks extracted from the collection */
  mentalModels: {
    name: string;
    description: string;
    application: string;
  }[];

  /** Named tools/products/frameworks with verdicts */
  tools: {
    name: string;
    mentions: number;
    verdict: string;
  }[];

  /** Split into immediate and exploratory */
  actions: {
    thisWeek: string[];
    exploreFurther: string[];
  };

  /** Must-read tweets with actual quotes */
  mustReads: {
    tweetId: string;
    author: string;
    quote: string;
    insight: string;
  }[];

  /** Cross-pollination and non-obvious connections */
  connections: string[];

  stats: {
    totalBookmarks: number;
    uniqueAuthors: number;
    dateRange: { oldest: string; newest: string };
  };

  // Legacy fields for backward compatibility with cached briefs
  tldr?: string;
  themes?: { name: string; description: string; bookmarkCount: number }[];
  actionItems?: string[];
  topBookmarks?: { tweetId: string; reason: string }[];
}

// ============================================================
// Component Props Types
// ============================================================

export interface BookmarkCardProps {
  bookmark: Bookmark;
  onToggleRead?: (id: string) => void;
  onToggleStar?: (id: string) => void;
  onSelect?: (id: string, selected: boolean) => void;
  isSelected?: boolean;
}

export interface BookmarkListProps {
  bookmarks: Bookmark[];
  isLoading?: boolean;
  onLoadMore?: () => void;
  hasMore?: boolean;
}

// ============================================================
// Studio Types
// ============================================================

export interface StudioCitation {
  index: number;
  tweetId: string;
  bookmarkId: string;
  author: string;
  content: string;
  tweetUrl: string;
}

export interface StudioCoverage {
  analyzedCount: number;
  totalFound: number;
  analyzedBookmarkIds: string[];
}

export interface StudioMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  citations?: StudioCitation[];
  coverage?: StudioCoverage;
  createdAt: string;
}
