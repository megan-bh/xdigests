import '@testing-library/jest-dom';
import { vi } from 'vitest';

// Mock environment variables
vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'test-encryption-key-32-bytes-long!!');
vi.stubEnv('X_CLIENT_ID', 'test-client-id');
vi.stubEnv('AI_API_KEY', 'sk-test-key');
vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://test.supabase.co');
vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'test-anon-key');

// Mock fetch globally
global.fetch = vi.fn();

// Reset mocks between tests
beforeEach(() => {
  vi.clearAllMocks();
});
