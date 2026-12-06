import { createClient } from '@supabase/supabase-js';

// Raw REST URL provided for project; strip trailing `/rest/v1` because
// @supabase/supabase-js automatically appends `/rest/v1` to the base project URL.
const RAW_SUPABASE_URL = 'https://czgdpmmrbariurvjbvjq.supabase.co/rest/v1/';

export const SUPABASE_URL = RAW_SUPABASE_URL.replace(/\/rest\/v1\/?$/i, '');
export const SUPABASE_ANON_KEY = 'sb_publishable_n8QaKQzG-kbc6BScnZHZEg_XPnJiIM6';

export const PAPER_STATE_TABLE = 'paper_account_state';
export const PAPER_STATE_RECORD_ID = 'default';

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
});
