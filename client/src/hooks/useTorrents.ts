import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiService } from '../services/api';

export const useTorrents = () => {
  const queryClient = useQueryClient();

  // Query to get all torrents
  const torrentsQuery = useQuery({
    queryKey: ['torrents'],
    queryFn: () => apiService.getTorrents(),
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
  return useQuery({
    queryKey: ['torrent', id],
    queryFn: () => apiService.getTorrentDetails(id),
    enabled: !!id,
    refetchInterval: false, // Disables polling as we have websocket updates
  });
};

export const useTorrentSubtitles = (id: string) => {
  return useQuery({
    queryKey: ['subtitles', id],
    queryFn: () => apiService.getSubtitles(id),
    enabled: !!id,
  });
};
