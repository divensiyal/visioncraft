import "@fontsource-variable/bricolage-grotesque";
import "./styles.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";

import Home from "./pages/Home";
import ProjectLayout from "./pages/ProjectLayout";
import ImagesStep from "./pages/ImagesStep";
import LabelStep from "./pages/LabelStep";
import ReviewStep from "./pages/ReviewStep";
import TrainStep from "./pages/TrainStep";
import Shell from "./components/Shell";
import { adoptWorkspaceFromLink, setWorkspace } from "./lib/api";
import { toast } from "./lib/toast";

// Opened from an "Open on your phone" link? Switch to that workspace before anything loads.
const switched = adoptWorkspaceFromLink();
if (switched) {
  toast.show({
    message: "Opened your detectors from your other device.",
    duration: 8000,
    action: {
      label: "Undo",
      run: () => {
        setWorkspace(switched.previous);
        window.location.reload();
      },
    },
  });
}

// onnxruntime-web is large: only load it when someone opens the Deploy step.
const DeployStep = lazy(() => import("./pages/DeployStep"));

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 5_000, refetchOnWindowFocus: false, retry: 1 } },
});

const router = createBrowserRouter([
  {
    element: <Shell />,
    children: [
      { path: "/", element: <Home /> },
      {
        path: "/p/:projectId",
        element: <ProjectLayout />,
        children: [
          { index: true, element: <ImagesStep /> },
          { path: "label", element: <LabelStep /> },
          { path: "review", element: <ReviewStep /> },
          { path: "review/:imageId", element: <ReviewStep /> },
          { path: "train", element: <TrainStep /> },
          {
            path: "deploy",
            element: (
              <Suspense fallback={<p className="muted">Loading the in-browser runtime…</p>}>
                <DeployStep />
              </Suspense>
            ),
          },
        ],
      },
    ],
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
