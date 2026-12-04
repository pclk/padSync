"use client";
import { createContext } from "react";
import { DEFAULT_VIEW, type LayerView } from "@/lib/layers";

/** The notebook's layer view for its sections (FT-037). `layered` false: one layer, nothing filtered. */
export interface LayerState { view: LayerView; layered: boolean }
export const NO_LAYERS: LayerState = { view: DEFAULT_VIEW, layered: false };
export const LayerContext = createContext<LayerState>(NO_LAYERS);
