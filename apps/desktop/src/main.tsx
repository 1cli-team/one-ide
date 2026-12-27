import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Tooltip } from "@base-ui/react/tooltip";
import App from "./App";
import { client } from "./api";
import { initAppearance } from "./settings/Appearance";
import "./styles/index.css";

if (navigator.userAgent.includes("Macintosh")) document.documentElement.dataset.macos = "";
initAppearance();

createRoot(document.getElementById("root")!).render(
	<QueryClientProvider client={client}>
		<Tooltip.Provider delay={500} timeout={300} closeDelay={100}>
			<App />
		</Tooltip.Provider>
	</QueryClientProvider>,
);
