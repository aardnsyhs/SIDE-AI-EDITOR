export interface SubtitleCard {
  id: string;
  startFrame: number;
  endFrame: number;
  text: string;
  words?: {
    word: string;
    startFrame: number;
    endFrame: number;
  }[];
}

export interface VideoMetadata {
  sourceVideoPath: string;
  durationInSeconds: number;
  fps: number;
  width: number;
  height: number;
}

export interface CompositionProps {
  sourceVideoSrc: string;
  bgmAudioSrc?: string;
  subtitles: SubtitleCard[];
  watermarkText?: string;
  precomposited?: boolean;
}
