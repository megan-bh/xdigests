-- Studio conversations: persist Q&A sessions
create table studio_conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  messages jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Index for listing user's conversations (most recent first)
create index studio_conversations_user_updated on studio_conversations (user_id, updated_at desc);

-- RLS
alter table studio_conversations enable row level security;

create policy "Users can read own conversations"
  on studio_conversations for select
  using (auth.uid() = user_id);

create policy "Users can insert own conversations"
  on studio_conversations for insert
  with check (auth.uid() = user_id);

create policy "Users can update own conversations"
  on studio_conversations for update
  using (auth.uid() = user_id);

create policy "Users can delete own conversations"
  on studio_conversations for delete
  using (auth.uid() = user_id);
