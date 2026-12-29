import { useState, useEffect } from 'react';
import { supabase } from '../supabaseClient';

export function useAdmin(ownerId?: string | null) {
  const [userId, setUserId] = useState<string | null>(null);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [hasSession, setHasSession] = useState<boolean>(false);
  const [loadingAdmin, setLoadingAdmin] = useState<boolean>(true);
  const [isSiteAdmin, setIsSiteAdmin] = useState<boolean>(false);
  const [loadingRole, setLoadingRole] = useState<boolean>(true);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      const session = data.session;
      setHasSession(!!session);
      setUserId(session?.user?.id ?? null);
      setUserEmail(session?.user?.email ?? null);
      setLoadingAdmin(false);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setHasSession(!!session);
      setUserId(session?.user?.id ?? null);
      setUserEmail(session?.user?.email ?? null);
    });

    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    let cancelled = false;

    if (!userId) {
      setIsSiteAdmin(false);
      setLoadingRole(false);
      return;
    }

    setLoadingRole(true);
    supabase
      .from('profiles')
      .select('role')
      .eq('id', userId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          setIsSiteAdmin(false);
        } else {
          setIsSiteAdmin((data as { role?: string } | null)?.role === 'admin');
        }
        setLoadingRole(false);
      });

    return () => {
      cancelled = true;
    };
  }, [userId]);

  const isAdmin =
    ownerId === undefined
      ? hasSession && isSiteAdmin
      : Boolean(hasSession && userId && (!ownerId || ownerId === userId));

  return { isAdmin, loadingAdmin, isSiteAdmin, loadingRole, userId, userEmail };
}
