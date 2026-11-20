import React from "react";
import { Composition } from "remotion";
import { SideVideoComposition } from "./Composition";
import layoutConfig from "../config/layout.json";

export const Root: React.FC = () => {
  return (
    <>
      <Composition
        id="SideVideo"
        component={SideVideoComposition}
        durationInFrames={60 * 30} // Default 30s preview
        fps={layoutConfig.canvas.fps}
        width={layoutConfig.canvas.width}
        height={layoutConfig.canvas.height}
        defaultProps={{
          sourceVideoSrc: "",
          subtitles: [
            {
              id: "sample-1",
              startFrame: 30,
              endFrame: 150,
              text: "MENGKUDETA NEGARA INI",
            },
            {
              id: "sample-2",
              startFrame: 180,
              endFrame: 330,
              text: "SATU SETENGAH JAM NELPON\nKAN",
            },
          ],
          watermarkText: "[ SIDE ] • oX",
        }}
      />
    </>
  );
};
