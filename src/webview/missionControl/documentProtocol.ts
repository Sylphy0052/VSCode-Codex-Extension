export type DocumentRequest =
  | { op: 'pick' }
  | { op: 'refresh'; snapshot: string }
  | { op: 'open'; snapshot: string; edge: number; side: 'from' | 'to' };

export interface DocumentEdge {
  from: string;
  to: string;
  sourceLine: number;
  targetLine: number;
  heading: string;
}

export interface DocumentGraph {
  nodes: string[];
  edges: DocumentEdge[];
  broken: { sourceLine: number; destination: string; reason: 'file' | 'heading' }[];
}

export interface DocumentScreen extends DocumentGraph {
  snapshot: string;
  current: string;
  text: string;
  incomplete: boolean;
}
