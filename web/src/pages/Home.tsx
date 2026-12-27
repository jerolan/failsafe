import { Empty } from "../components/feedback";
import { useTitle } from "../title";

export function Home() {
  useTitle("Home");
  return (
    <Empty title="You are ready to start">
      <p>Projects arrive in the next version.</p>
    </Empty>
  );
}
