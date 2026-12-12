// No credentials or external network needed by these isolated component tests.
process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://supabase.example.invalid';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'fixture-only-not-a-credential';
globalThis.fetch = async () => { throw new Error('Uninjected network is forbidden in studio control tests'); };
