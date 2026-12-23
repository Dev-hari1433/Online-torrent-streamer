import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiService } from '../services/api';

export const useTorrents = () => {
  const queryClient = useQueryClient();

  // Query to get all torrents
  const torrentsQuery = useQuery({
    queryKey: ['torrents'],
    queryFn: () => apiService.getTorrents(),
    refetchInterval: 3000,
    refetchOnWindowFocus: true,
  });

  // Mutation to add magnet URL
  const addMagnetMutation = useMutation({
    mutationFn: (magnetUrl: string) => apiService.addMagnet(magnetUrl),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['torrents'] });
    },
  });

  // Mutation to upload torrent file
  const uploadTorrentMutation = useMutation({
    mutationFn: (file: File) => apiService.uploadTorrentFile(file),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['torrents'] });
    },
  });

  // Mutation to remove torrent session
  const removeTorrentMutation = useMutation({
    mutationFn: (id: string) => apiService.removeTorrent(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['torrents'] });
    },
  });

  return {
    torrents: torrentsQuery.data || [],
    isLoading: torrentsQuery.isLoading,
    isError: torrentsQuery.isError,
    refetch: torrentsQuery.refetch,
    addMagnet: addMagnetMutation.mutateAsync,
    isAddingMagnet: addMagnetMutation.isPending,
    uploadTorrent: uploadTorrentMutation.mutateAsync,
    isUploadingTorrent: uploadTorrentMutation.isPending,
    removeTorrent: removeTorrentMutation.mutateAsync,
    isRemovingTorrent: removeTorrentMutation.isPending,
  };
};

export const useTorrentDetails = (id: string) => {
  // Fallback polling when WS offline — handled via enabled refetchInterval function
  // We keep websocket as primary, but poll every 3s if stale
  return useQuery({
    queryKey: ['torrent', id],
    queryFn: () => apiService.getTorrentDetails(id),
    enabled: !!id,
    // Tight while metadata resolves (playback starts on it), relaxed afterwards.
    refetchInterval: (query) => (query.state.data?.isReady ? 3000 : 700),
    staleTime: 500,
    refetchOnWindowFocus: false,
  });
};

export const useTorrentSubtitles = (id: string) => {
  return useQuery({
    queryKey: ['subtitles', id],
    queryFn: () => apiService.getSubtitles(id),
    enabled: !!id,
  });
};

export const useMediaInfo = (id: string, fileId: string) => {
  return useQuery({
    queryKey: ['media-info', id, fileId],
    queryFn: () => apiService.getMediaInfo(id, fileId),
    enabled: !!id && !!fileId,
    staleTime: 30000,
  });
};

export const usePlaybackInfo = (id: string, fileId: string, traceId?: string, userActionAt?: number) => {
  return useQuery({
    queryKey: ['playback', id, fileId, traceId],
    queryFn: () => apiService.getPlaybackInfo(id, fileId, traceId, userActionAt),
    enabled: !!id && !!fileId,
    staleTime: 10000,
    refetchInterval: (q) => {
      const data = q.state.data as any;
      // The probe decides how the title must be played; learn it right away.
      if (!data?.probe) return 1000;
      // Poll faster until duration known and fully available
      if (!data?.duration) return 4000;
      if (data?.availability !== 'fully_available') return 5000;
      return false as any;
    },
  });
};

export const useDiscoveryState = (id: string, enabled: boolean) => {
  return useQuery({
    queryKey: ['discovery', id],
    queryFn: () => apiService.getDiscoveryState(id),
    enabled: !!id && enabled,
    refetchInterval: 2000,
    staleTime: 1000,
  });
};
