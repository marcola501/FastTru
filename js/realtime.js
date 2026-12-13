/**
 * Supabase Realtime subscription manager using PII-free `public.shop_realtime_ticks` (RF11 / Pentest V-03).
 */

export function subscribeToBarbershopRealtime(
  supabase,
  barbershopId,
  { onBarbershopChange, onQueueChange, onStatusChange } = {}
) {
  if (!supabase || typeof supabase.channel !== 'function' || !barbershopId) {
    return () => {};
  }

  const channelName = `barberqueue-live-${barbershopId}`;
  const channel = supabase
    .channel(channelName)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'shop_realtime_ticks',
        filter: `barbershop_id=eq.${barbershopId}`,
      },
      (payload) => {
        const source = payload?.new?.event_source || payload?.old?.event_source || 'queue';
        if (source === 'queue') {
          if (typeof onQueueChange === 'function') {
            onQueueChange(payload);
          } else if (typeof onBarbershopChange === 'function') {
            onBarbershopChange(payload);
          }
        } else if (typeof onBarbershopChange === 'function') {
          onBarbershopChange(payload);
        } else if (typeof onQueueChange === 'function') {
          onQueueChange(payload);
        }
      }
    )
    .subscribe((status) => {
      if (typeof onStatusChange === 'function') {
        onStatusChange(status);
      }
    });

  return () => {
    try {
      if (typeof supabase.removeChannel === 'function') {
        supabase.removeChannel(channel);
      } else if (channel && typeof channel.unsubscribe === 'function') {
        channel.unsubscribe();
      }
    } catch {
      // Ignore channel cleanup errors on teardown
    }
  };
}
