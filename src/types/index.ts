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

export interface TypographyConfigOverrides {
  watermarkFontSize?: number;
  watermarkOpacity?: number;
  watermarkShadow?: boolean;
  subtitleFontSize?: number;
  subtitleStrokeWidth?: number;
  subtitleShadow?: boolean;
}

export interface CompositionProps {
  sourceVideoSrc: string;
  bgmAudioSrc?: string;
  subtitles: SubtitleCard[];
  watermarkText?: string;
  precomposited?: boolean;
  typographyOverrides?: TypographyConfigOverrides;
}
