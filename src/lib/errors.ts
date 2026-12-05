/**
 * User-friendly error messages for common errors.
 * Maps technical errors to human-readable messages.
 */

export const ERROR_MESSAGES: Record<string, string> = {
  // Web "Sign in with X" (OAuth) errors — shown on /login
  'auth_failed': 'Unable to sign in. Please try again.',
  'oauth_denied': 'You cancelled the X authorization. Tap "Sign in with X" to try again.',
  'invalid_state': 'Your sign-in session expired. Please try signing in again.',
  'missing_verifier': 'Your sign-in session expired. Please try signing in again.',
  'missing_params': 'Sign-in didn\'t complete. Please try again.',
  'callback_failed': 'Sign-in didn\'t complete. Please try again.',
  // Supabase Auth didn't answer (paused, unreachable, 5xx) — not the user's credentials.
  'service_unavailable': 'xDigests is temporarily unavailable. Please try again in a few minutes.',

  // Sync errors
  'sync_failed': 'Unable to sync. Please try again.',
  'categorization_failed': 'AI categorization failed. Please try again.',
  
  // Search errors
  'search_failed': 'Search failed. Please try again.',
  'search_no_embeddings': 'Bookmarks need to be analyzed first. Go to Settings → Run AI Analysis.',
  'search_query_too_short': 'Please enter at least 2 characters to search.',
  
  // AI/Analysis errors
  'analysis_failed': 'AI analysis failed. Please try again.',
  'ai_error': 'The AI service is unavailable right now. Please try again shortly.',
  'rate_limited': 'Too many requests. Please try again in a minute.',
  'no_bookmarks_to_analyze': 'No bookmarks to analyze. Sync your bookmarks first.',
  
  // Export errors
  'export_failed': 'Unable to export bookmarks. Please try again.',
  'export_no_bookmarks': 'No bookmarks to export.',
  
  // Category errors
  'category_exists': 'A category with this name already exists.',
  'category_not_found': 'Category not found.',
  'category_create_failed': 'Unable to create category. Please try again.',
  
  // Generic errors
  'unauthorized': 'Please log in to continue.',
  'not_found': 'The requested resource was not found.',
  'server_error': 'Something went wrong. Please try again later.',
  'network_error': 'Unable to connect. Please check your internet connection.',
  'unknown': 'An unexpected error occurred. Please try again.',
};

/**
 * Gets a user-friendly error message from an error code or Error object.
 */
export function getErrorMessage(error: string | Error | unknown): string {
  if (typeof error === 'string') {
    return ERROR_MESSAGES[error] || error;
  }
  
  if (error instanceof Error) {
    // Check if it's a known error code
    if (ERROR_MESSAGES[error.message]) {
      return ERROR_MESSAGES[error.message];
    }
    
    // Check for common error patterns
    const message = error.message.toLowerCase();
    
    if (message.includes('network') || message.includes('fetch')) {
      return ERROR_MESSAGES['network_error'];
    }
    
    if (message.includes('unauthorized') || message.includes('401')) {
      return ERROR_MESSAGES['unauthorized'];
    }
    
    if (message.includes('rate limit') || message.includes('429')) {
      return ERROR_MESSAGES['rate_limited'];
    }

    if (message.includes('openai') || message.includes('ai_api_key')) {
      return ERROR_MESSAGES['ai_error'];
    }
    
    // Return the original message if it's already user-friendly (short enough)
    if (error.message.length < 100 && !message.includes('error:')) {
      return error.message;
    }
  }
  
  return ERROR_MESSAGES['unknown'];
}

/**
 * Error class for API errors with user-friendly messages.
 */
export class AppError extends Error {
  code: string;
  userMessage: string;
  status: number;

  constructor(code: string, status: number = 500, technicalMessage?: string) {
    super(technicalMessage || code);
    this.code = code;
    this.status = status;
    this.userMessage = ERROR_MESSAGES[code] || ERROR_MESSAGES['unknown'];
    this.name = 'AppError';
  }

  toJSON() {
    return {
      error: this.userMessage,
      code: this.code,
    };
  }
}
