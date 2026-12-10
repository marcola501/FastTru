/**
 * Supabase Realtime subscription manager for live queue and barbershop updates (RF11).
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
        table: 'barbershops',
        filter: `id=eq.${barbershopId}`,
      },
      (payload) => {
        if (typeof onBarbershopChange === 'function') {
          onBarbershopChange(payload);
        }
      }
    )
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'queue_entries',
        filter: `barbershop_id=eq.${barbershopId}`,
      },
      (payload) => {
        if (typeof onQueueChange === 'function') {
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
