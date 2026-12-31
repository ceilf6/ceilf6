import { useEffect } from "react";
import { PageTransition } from "../components/PageTransition";
import { WaterfallGallery } from "../components/WaterfallGallery";
import { albums } from "../data/albums";
import "./Awards.css";

export default function Albums() {
  useEffect(() => {
    document.title = "王景宏 · 光影图册";
  }, []);

  return (
    <PageTransition testId="page-albums">
      <main className="awards-page">
        <h1 className="awards-title">光影图册</h1>
        <div className="main-content">
          <WaterfallGallery
            items={albums}
            viewerPath="/albums/viewer"
            itemLabel="图片"
          />
        </div>
      </main>
    </PageTransition>
  );
}
