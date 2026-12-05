-- Studio briefs: persist AI-generated briefs per source
create table studio_briefs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  source_type text not null check (source_type in ('category', 'tag', 'author')),
  source_value text not null,
  source_label text not null,
  content jsonb not null,
  bookmark_count_at_generation int not null,
  model text not null,
  tokens_used int,
  custom_prompt text,
  generated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint studio_briefs_user_source_unique unique (user_id, source_type, source_value)
);

-- Index for fast lookups
create index studio_briefs_user_lookup on studio_briefs (user_id, source_type, source_value);

-- RLS
alter table studio_briefs enable row level security;

create policy "Users can read own studio briefs"
  on studio_briefs for select
  using (auth.uid() = user_id);

create policy "Users can insert own studio briefs"
  on studio_briefs for insert
  with check (auth.uid() = user_id);

create policy "Users can update own studio briefs"
  on studio_briefs for update
  using (auth.uid() = user_id);

create policy "Users can delete own studio briefs"
  on studio_briefs for delete
  using (auth.uid() = user_id);
