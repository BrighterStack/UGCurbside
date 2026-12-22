import type { MetadataRoute } from "next";

// Lets the tablet page be added to the Android home screen and open full screen.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Curbside arrivals",
    short_name: "Curbside",
    start_url: "/tablet",
    display: "fullscreen",
    background_color: "#111111",
    theme_color: "#111111",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
  };
}
